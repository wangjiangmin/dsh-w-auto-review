/**
 * src/review/script-refs.ts —— 迁移自旧 lib/review.js（795-1258）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import fs from 'node:fs';
import path from 'node:path';

import { parseWslUncPath, wslUncPathOf } from './wsl.js';

/** 可能是「被执行脚本」的扩展名。 */
export const SCRIPT_EXTS = new Set([
    '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx',
    '.rb', '.pl', '.lua', '.bat', '.cmd', '.mk',
]);
/** 解释器/运行器：其后第一个「像路径」的参数往往就是脚本文件。 */
export const INTERPRETERS = new Set([
    'node', 'nodejs', 'deno', 'bun', 'bash', 'sh', 'zsh', 'fish', 'pwsh', 'powershell',
    'python', 'python3', 'py', 'ruby', 'perl', 'lua', 'npx', 'pnpm', 'yarn', 'cmd', 'wsl',
]);
/**
 * shell 关键字/常用只读命令：它们本身不是脚本名，避免把 `cd`、`echo` 之类当成脚本路径。
 * 注意：解释器（INTERPRETERS）不在此列，它们要先被识别出来再取下一个参数。
 */
export const SHELL_KEYWORDS = new Set([
    'cd', 'then', 'do', 'done', 'fi', 'else', 'elif', 'if', 'for', 'in', 'while', 'until', 'case', 'esac',
    'echo', 'export', 'sudo', 'env', 'set', 'source', 'exec', 'chmod', 'chown', 'time', 'function',
    'return', 'local', 'readonly', 'declare', 'typeset', 'unset', 'alias', 'hash', 'pwd', 'date',
    'curl', 'wget', 'git', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'systemctl', 'service',
    'ls', 'cat', 'grep', 'rg', 'sed', 'awk', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'head', 'tail',
    'find', 'xargs', 'tee', 'test', 'true', 'false', 'which', 'command', 'type', 'eval', 'read',
    'shift', 'trap', 'umask', 'ulimit', 'wait', 'kill', 'sleep', 'printf', 'sort', 'uniq', 'wc',
    'cut', 'tr', 'dirname', 'basename', 'realpath', 'stat', 'file', 'printenv', 'exit', 'cd..',
]);
/**
 * 去掉 heredoc 正文，避免把正文里的 `cd`、`python` 之类的词当成命令来解析。
 *
 * 只识别常见形态：`<<WORD`、`<<-WORD`、`<<'WORD'`、`<<"WORD"`。正文从下一行开始，
 * 到「只含 WORD 的一行」结束（允许行尾分号）。
 *
 * @param {string} command
 * @returns {string}
 */
export function stripHeredocs(command) {
    if (!command.includes('<<'))
        return command;
    const lines = command.split(/\r?\n/u);
    /** @type {string[]} */
    const kept = [];
    /** @type {string | undefined} */
    let stopWord;
    for (const line of lines) {
        if (stopWord !== undefined) {
            const trimmed = line.trim().replace(/;$/u, '').trim();
            if (trimmed === stopWord)
                stopWord = undefined;
            continue;
        }
        kept.push(line);
        const match = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?/u.exec(line);
        if (match !== null)
            stopWord = match[1];
    }
    return kept.join('\n');
}
/**
 * 按 shell 习惯粗略切词（保留引号内的整体）。只需要认出「解释器 + 脚本路径」，不追求完整语法。
 * @param {string} command
 * @returns {string[]}
 */
export function shellTokens(command) {
    const tokens = [];
    let buffer = '';
    /** @type {string | undefined} */
    let quote = undefined;
    for (const ch of command) {
        if (quote !== undefined) {
            if (ch === quote)
                quote = undefined;
            else
                buffer += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            if (buffer !== '')
                tokens.push(buffer);
            buffer = '';
            continue;
        }
        buffer += ch;
    }
    if (buffer !== '')
        tokens.push(buffer);
    return tokens;
}
/**
 * 从命令里推断「相对路径的基准目录」。
 *
 * `cd /srv/app && bash deploy.sh` 里的 `deploy.sh` 是相对 `/srv/app`，不是会话 cwd。
 * 只看会话 cwd 会把路径解析到错误目录 → 正文读不到 → 白丢一次人工确认。
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {string} 用于解析脚本相对路径的目录
 */
export function scriptBaseOf(command, cwd) {
    let base = cwd === '' ? process.cwd() : cwd;
    if (typeof command !== 'string' || command === '')
        return base;
    const tokens = shellTokens(command);
    for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i] !== 'cd')
            continue;
        let target = '';
        for (let j = i + 1; j < tokens.length && j < i + 4; j += 1) {
            const token = tokens[j];
            if (token === '' || token.startsWith('-'))
                continue;
            target = token;
            break;
        }
        if (target === '')
            continue;
        // v0.9.9：`cd /d/work/app; node x` 里 `;` 会被当 token 一部分，剥掉尾部分隔符再解析。
        target = target.replace(/[;&|]+$/u, '');
        if (target === '')
            continue;
        if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(target))
            continue;
        const unc = wslUncPathOf(target, base);
        if (unc !== undefined)
            return unc;
        if (target.startsWith('/')) {
            // v0.9.9：Git Bash / MSYS 的 `/c/Users/...`、`/d/work/...` 是本机盘符路径的另一种写法。
            // 旧实现一律 `continue`，于是 `cd /c/…/dsh-wjm-auto-review && node ./x.mjs` 的 base
            // 仍是会话 cwd，脚本被解析成 `<workspace>/x.mjs` → missing → 审查看不到正文。
            const msys = /^\/([A-Za-z])\/(.*)$/u.exec(target);
            if (msys === null)
                continue;
            base = `${msys[1].toUpperCase()}:\\${msys[2].split('/').join('\\')}`;
            continue;
        }
        // v0.9.9：累积多个 `cd`（`cd a && cd b && node x.mjs`），后一个覆盖前一个；不再只认第一个。
        base = path.isAbsolute(target) ? path.normalize(target) : path.resolve(base, target);
    }
    return base;
}
/**
 * 动态引用（无法静态定位的脚本来源）。
 *
 * 实测事故（2026-12-08）：`& $py "G:\教程\...\_pyc2src.py"` 一个脚本都抽不出来，原因是
 *   · `$py` 不是解释器名 → `isInterpreter` 为假；
 *   · 脚本路径含中文（教程/学习/软考）→ 旧的 `pathLike` 正则 `[A-Za-z0-9_.:~\\/-]` 直接判假；
 *   · 于是静默丢弃，AI 只看到一条"没有脚本的命令"，无从判断。
 *
 * 0.6.0 起：**认不出的东西也要带出去**，标记成 dynamic / missing，让 AI 自己决定怎么办。
 */
export const DYNAMIC_TOKEN_RE = /^(?:\$|\$\{)`?|^%[^%]+%$|^`/u;
/** 路径形态的粗判：排除选项、空白、引号与 shell 元字符；**不限字符集**（中文/emoji 路径都算）。 */
export const PATH_LIKE_RE = /^[^\s"'|&;<>`(){}$]+$/u;
/** TypeScript 类型声明不是可执行脚本（v0.7.2 A1：`Cesium.d.ts` 曾被当成脚本）。 */
export const SCRIPT_DECLARATION_RE = /\.d\.(?:ts|mts|cts)$/iu;
/** 命令前缀包装器：跳过它们再判断真正的段头。 */
export const WRAPPER_HEADS = new Set([
    'sudo', 'doas', 'nohup', 'time', 'env', 'exec', 'nice', 'command', 'builtin',
    // v0.7.2（EXT-R1）：以下包装器此前未收录，导致 `timeout 30 bash x.sh`、`wsl bash x.sh`
    // 这类常见写法在 executeOnly=true 下**静默**丢掉脚本正文（v0.7.1 靠全 token 扫描还能读到）。
    'timeout', 'watch', 'xargs', 'stdbuf', 'wsl',
]);
/**
 * 包装器自己的「带值选项」：消费选项时必须把值一起跳过，
 * 否则 `sudo -u root bash x.sh` 会把 `root`、`timeout 30 bash x.sh` 会把 `30` 当成命令头。
 * 只列**确实需要值**的选项；布尔开关（`-i`、`-E`、`-e`、`--preserve-status` 等）不在表里。
 */
export const WRAPPER_VALUE_OPTS = new Map([
    ['sudo', new Set(['-u', '--user', '-g', '--group', '-p', '--prompt', '-C', '--close-from', '-h', '--host',
            '-r', '--role', '-t', '--type', '-U', '--other-user', '-R', '--chroot', '-T', '--command-timeout',
            '-D', '--chdir'])],
    ['nice', new Set(['-n', '--adjustment'])],
    ['env', new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])],
    ['stdbuf', new Set(['-i', '-o', '-e', '--input', '--output', '--error'])],
    ['watch', new Set(['-n', '--interval'])],
    ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
    ['xargs', new Set(['-n', '--max-args', '-I', '--replace', '-P', '--max-procs', '-L', '--max-lines',
            '-s', '--max-chars', '-E', '--eof', '-d', '--delimiter', '-a', '--arg-file'])],
    ['wsl', new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type', '--entrypoint'])],
]);
/**
 * 跳过包装器自身的选项与选项值，返回「真正的命令头」下标。
 * @param {string[]} tokens
 * @param {number} at 包装器之后的下标
 * @param {string} bare 包装器基名（小写、无后缀）
 * @returns {number}
 */
export function skipWrapperOptions(tokens, at, bare) {
    const valueOpts = WRAPPER_VALUE_OPTS.get(bare) ?? new Set();
    let i = at;
    while (i < tokens.length) {
        const token = tokens[i];
        if (token === '') {
            i += 1;
            continue;
        }
        // `command -v bash` / `builtin -V foo` 是查询，不是执行：整段到此为止，别把 bash 当被执行的脚本。
        if ((bare === 'command' || bare === 'builtin') && /^-[vV]$/u.test(token))
            return tokens.length;
        if (token === '--') {
            i += 1;
            break;
        }
        if (token.startsWith('-')) {
            // `--user=root` 这类自带值的选项跳过自身即可。
            if (token.includes('=')) {
                i += 1;
                continue;
            }
            // `-u root` / `-n 5` / `--signal KILL`：选项与值一起跳。
            if (valueOpts.has(token)) {
                i += 2;
                continue;
            }
            // 无值开关或自带值的短选项（`-i`、`-oL`、`-n1`）。
            i += 1;
            continue;
        }
        // 包装器的位置参数：timeout 的时长、env 的 `VAR=VAL` 赋值。
        if (bare === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/u.test(token)) {
            i += 1;
            continue;
        }
        if (bare === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
            i += 1;
            continue;
        }
        break;
    }
    return i;
}
/**
 * 取 token 的「基名」：去掉目录与 Windows 可执行后缀，用于解释器/关键字判定。
 * @param {string} token
 * @returns {string}
 */
export function baseBareOf(token) {
    const value = String(token).replace(/\\/gu, '/');
    const base = value.split('/').pop() ?? value;
    return base.toLowerCase().replace(/\.(exe|cmd|bat)$/u, '');
}
/**
 * 这个 token 是否「直接就是一个脚本文件」（`./deploy.sh`、`x.ps1`）。
 * 类型声明（`.d.ts`）不算；选项、非路径形态、shell 关键字与解释器名也不算。
 * @param {string} token
 * @returns {boolean}
 */
export function isScriptToken(token) {
    if (typeof token !== 'string' || token === '' || token.startsWith('-'))
        return false;
    if (!PATH_LIKE_RE.test(token))
        return false;
    const value = token.replace(/\\/gu, '/');
    const ext = path.extname(value).toLowerCase();
    if (!SCRIPT_EXTS.has(ext))
        return false;
    if (SCRIPT_DECLARATION_RE.test(token))
        return false;
    const bare = baseBareOf(token);
    return !SHELL_KEYWORDS.has(bare) && !INTERPRETERS.has(bare);
}
/**
 * 按 shell 命令分隔符（`&&` `||` `;` `|` 换行，PowerShell 的 `&`）切段；引号内的分隔符不算。
 * @param {string} command
 * @returns {string[]}
 */
export function splitCommandSegments(command) {
    /** @type {string[]} */
    const segments = [];
    let current = '';
    let quote = '';
    for (let i = 0; i < command.length; i += 1) {
        const ch = command[i];
        if (quote !== '') {
            current += ch;
            if (ch === '\\' && quote === '"' && command[i + 1] !== undefined) {
                current += command[i + 1];
                i += 1;
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '\\' && command[i + 1] !== undefined) {
            current += ch + command[i + 1];
            i += 1;
            continue;
        }
        if (ch === '&' || ch === '|' || ch === ';' || ch === '\n' || ch === '\r') {
            // `&>` 是重定向（`cmd > out 2>&1` 里的 `>&` 语义），不是命令分隔。
            if (ch === '&' && command[i + 1] === '>') {
                current += '&>';
                i += 1;
                continue;
            }
            segments.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    segments.push(current);
    return segments.map((segment) => segment.trim()).filter((segment) => segment !== '');
}
/**
 * 解释器之后的参数里取脚本：命名解释器取第一个「像脚本」的参数；
 * 动态解释器（`& $py`）继续收集所有脚本扩展名参数（实测 `& $exe show.cjs probe.cjs` 两个都要）。
 * @param {string[]} tokens
 * @param {number} at 解释器所在下标
 * @param {boolean} dynamic
 * @returns {string[]}
 */
function interpreterArgsOf(tokens, at, dynamic) {
    /** @type {string[]} */
    const out = [];
    let sawArg = false;
    for (let j = at + 1; j < tokens.length; j += 1) {
        const arg = tokens[j];
        if (arg === '' || arg.startsWith('-'))
            continue;
        sawArg = true;
        if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(arg))
            break;
        if (DYNAMIC_TOKEN_RE.test(arg)) {
            // 参数本身是动态的（`& $py $script`）：记下来，别当没这回事。
            out.push(arg);
            break;
        }
        if (!PATH_LIKE_RE.test(arg))
            break;
        if (arg.includes('=') && !arg.includes('/') && !arg.includes('\\'))
            break;
        if (isScriptToken(arg))
            out.push(arg);
        else if (!dynamic && out.length === 0)
            break;
        if (!dynamic && out.length > 0)
            break;
    }
    // 解释器后面什么都没有 → 这次执行的脚本无法定位。
    if (out.length === 0 && !sawArg)
        out.push(`<${tokens[at]} 的执行目标未知>`);
    return out;
}
/**
 * 单个命令段里的脚本候选（执行位）。
 * @param {string} segment
 * @returns {string[]}
 */
function scriptCandidatesOfSegment(segment) {
    const tokens = shellTokens(segment);
    let i = 0;
    while (i < tokens.length) {
        const token = tokens[i];
        if (token === '&' || token === '!' || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
            i += 1;
            continue;
        }
        const bare = baseBareOf(token);
        if (WRAPPER_HEADS.has(bare)) {
            // v0.7.2（EXT-R1）：包装器要连自己的选项/选项值一起消费。只跳一个 token 时，
            // `timeout 30 bash x.sh` 会把 `30`、`sudo -u root bash x.sh` 会把 `root` 当命令头，
            // 于是返回 []、脚本正文静默不入 payload（相对 v0.7.1 是审查能力削弱）。
            i = skipWrapperOptions(tokens, i + 1, bare);
            continue;
        }
        if (INTERPRETERS.has(bare))
            return interpreterArgsOf(tokens, i, false);
        if (DYNAMIC_TOKEN_RE.test(token))
            return interpreterArgsOf(tokens, i, true);
        if (isScriptToken(token))
            return [token];
        return [];
    }
    return [];
}
/**
 * 收集本次调用里所有「脚本引用」，包括解析不出来的。
 *
 * @param {any} args 工具参数
 * @param {string} cwd 会话工作目录
 * @param {number} [max] 最多返回多少条
 * @returns {Array<{ raw: string, absolute?: string, kind: 'file' | 'missing' | 'dynamic' | 'not-a-file', note?: string }>}
 */
export function findScriptRefs(args: any, cwd: string, max = 5, cfg: any = undefined) {
    if (args === null || typeof args !== 'object')
        return [];
    /** @type {Array<{ raw: string, via: 'arg' | 'command' }>} */
    const candidates = [];
    for (const key of ['script_path', 'scriptPath', 'script']) {
        const value = args[key];
        if (typeof value === 'string' && value.trim() !== '')
            candidates.push({ raw: value.trim(), via: 'arg' });
    }
    const command = typeof args.command === 'string' ? stripHeredocs(args.command) : '';
    if (command !== '') {
        // v0.7.2（FIX-A/A-e1）：只收「真会被执行」的脚本引用。
        // 旧实现扫全命令所有 token，把 grep/sed 的参数（如 `Cesium.d.ts`）也当脚本，
        // 读不到就转人工；现在按命令段取执行位（段头或解释器后的第一个参数）。
        const executeOnly = cfg?.scriptRefs?.executeOnly !== false;
        if (executeOnly) {
            for (const segment of splitCommandSegments(command)) {
                for (const raw of scriptCandidatesOfSegment(segment))
                    candidates.push({ raw, via: 'command' });
            }
        }
        else {
            // 兼容开关：回到 v0.7.1 的全 token 扫描（不再推荐，仅用于临时对照）。
            const tokens = shellTokens(command);
            for (const token of tokens) {
                if (isScriptToken(token))
                    candidates.push({ raw: token, via: 'command' });
            }
        }
    }
    /** @type {Array<{ raw: string, absolute?: string, kind: 'file' | 'missing' | 'dynamic' | 'not-a-file', note?: string }>} */
    const refs = [];
    const seen = new Set();
    const base = scriptBaseOf(command, cwd === '' ? process.cwd() : cwd);
    for (const candidate of candidates) {
        const raw = candidate.raw;
        if (DYNAMIC_TOKEN_RE.test(raw) || raw.startsWith('<')) {
            const key = `dyn:${raw.toLowerCase()}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            refs.push({ raw, kind: 'dynamic', note: '脚本来自变量/运行期求值，静态分析拿不到正文' });
            if (refs.length >= max)
                break;
            continue;
        }
        const unc = wslUncPathOf(raw, base);
        const absolute = unc !== undefined
            ? unc
            : path.isAbsolute(raw)
                ? path.normalize(raw)
                : path.resolve(base, raw);
        const key = absolute.toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        const hasScriptExt = SCRIPT_EXTS.has(path.extname(absolute).toLowerCase());
        let stat;
        try {
            stat = fs.statSync(absolute);
        }
        catch {
            stat = undefined;
        }
        if (stat !== undefined && !stat.isFile()) {
            // 目录/包名（`pnpm --dir server typecheck` 里的 server）：不是脚本，但如实记一笔。
            if (hasScriptExt)
                refs.push({ raw, absolute, kind: 'not-a-file' });
            continue;
        }
        if (stat === undefined) {
            // WSL 的 UNC 路径在 Windows 侧 stat 不到是常态（9P 未挂载/发行版没起来），
            // 不能据此判「文件不存在」——交给 collectScriptPreviews 用 wsl.exe 兜底。
            if (parseWslUncPath(absolute) !== undefined) {
                if (hasScriptExt)
                    refs.push({ raw, absolute, kind: 'file', note: 'Windows 侧不可见，交由 WSL 兜底读取' });
                continue;
            }
            // 不存在：命令大概率会失败。对「命令行里明确当脚本用的 token」要留档，
            // 对只有扩展名像脚本的东西（如 `server`）不刷噪音。
            if (hasScriptExt)
                refs.push({ raw, absolute, kind: 'missing' });
            continue;
        }
        refs.push({ raw, absolute, kind: 'file' });
        if (refs.length >= max)
            break;
    }
    return refs;
}
/**
 * 从工具调用里推断「本次实际会执行的、确实存在的脚本文件」。
 *
 * 保留旧签名（ledger 复用判定仍只要真实文件）。要看**全部**引用（含解析不出来的），
 * 用 `findScriptRefs()`。
 *
 * @param {any} args 工具参数
 * @param {string} cwd 会话工作目录（用于解析相对路径）
 * @returns {string[]} 绝对路径，最多 3 个，已去重
 */
export function referencedScriptsOf(args, cwd, max = 3) {
    return findScriptRefs(args, cwd, Math.max(max, 8))
        .filter((ref) => ref.kind === 'file' && typeof ref.absolute === 'string')
        .map((ref) => /** @type {string} */ (ref.absolute))
        .slice(0, max);
}
