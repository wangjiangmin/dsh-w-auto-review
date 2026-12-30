/**
 * src/review/remote-shell.ts —— 迁移自旧 lib/remote-shell.js（14-355）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */
/**
 * 远端执行命令的本地化切分（v0.9.16）。
 *
 * ssh / plink / mosh / scp / sftp / rsync 把命令与路径送到的**远端主机**上执行，
 * 那里的 `/etc/sudoers`、`~/.ssh/id_rsa`、`rm -rf /data` 都不触及本机。
 * 规则层此前对整条 shell 文本做敏感路径与危险模式匹配，于是把远端诊断命令误判成
 * 「本地读凭据」「本地提权」（2026-12-21 `session-c70dfb27` 的三条 deny 即此）。
 *
 * 本模块只做一件事：把一条 shell 文本拆成「本地部分」与「远端载荷」，供规则层分别判定。
 * 它不做任何安全决策，也不读文件系统。
 */
/** 以「主机 + 远端命令」形态执行的命令族。 */
export const REMOTE_EXEC_HEADS = new Set(['ssh', 'plink', 'mosh', 'sshpass']);
/** 以「主机 + 远端路径」形态传输的命令族（scp/sftp 的 `host:path`、rsync 的 `host:path`）。 */
export const REMOTE_PATH_HEADS = new Set(['scp', 'sftp', 'rsync']);
/** 需要吃一个值的 ssh 选项；其余 `-x` 视为无值开关。 */
export const SSH_OPTS_WITH_VALUE = new Set([
    '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m',
    '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w',
]);
/** `host:path` 形态；要求冒号前是主机名（不是 `C:` 盘符）且路径以 `/`、`~`、`.` 起头。 */
export const REMOTE_PATH_TOKEN = /^(?!^[A-Za-z]:[\\/])([A-Za-z0-9_.@-]+):([~/].*)$/u;
/**
 * 本地无法静态确认结构的写法：命令替换会在 ssh 之前由本地 shell 求值，因此出现即不剥离，
 * 整段按本地处理（保守）。远端载荷里的 `bash -c`/`eval`/`xargs` 由远端规则递归判定。
 */
export const UNPARSEABLE = /\$\(|`/u;
/** 主机名之后的本地重定向写法（`2>/dev/null`、`2>&1`、`&>file` 等）。 */
export const LOCAL_REDIRECT_TOKEN = /^(?:\d*(?:>>?|<|<>|>\||&>>?|<<?)|(?:\d*)?>&\d+|&>>?\S+|\d*(?:>>?|<)\S+)$/u;
/**
 * 按空白切分命令段，尊重单/双引号与反斜杠转义；引号本身保留在 token 里。
 *
 * @param {string} segment 单条命令段
 * @returns {string[]}
 */
export function tokenize(segment) {
    const tokens = [];
    let current = '';
    let quote = null;
    for (let i = 0; i < segment.length; i += 1) {
        const ch = segment[i];
        if (quote === "'") {
            current += ch;
            if (ch === "'")
                quote = null;
            continue;
        }
        if (quote === '"') {
            current += ch;
            if (ch === '\\' && i + 1 < segment.length) {
                current += segment[i + 1];
                i += 1;
                continue;
            }
            if (ch === '"')
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            continue;
        }
        if (/\s/u.test(ch)) {
            if (current !== '') {
                tokens.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (current !== '')
        tokens.push(current);
    return tokens;
}
/**
 * 解析 ssh 族命令段：返回本地前缀与远端载荷。
 *
 * 本地前缀包含命令本身、全部选项（含 `-i <私钥>` 这类本地文件参数）与主机名；
 * 主机名之后的内容都是远端载荷。
 *
 * @param {string[]} tokens
 * @returns {{localPrefix: string, remote: string | undefined}}
 */
export function splitSshTokens(tokens) {
    let index = 0;
    // v0.9.42：`ssh -G` 只打印配置，不建立连接；`-G` 之后的主机名是查询目标，不是远端执行载荷。
    let printsConfig = false;
    // 跳过 sshpass / ssh / plink 这类包装前缀，直到真正的命令头。
    while (index < tokens.length) {
        const value = tokens[index];
        if (REMOTE_EXEC_HEADS.has(value)) {
            index += 1;
            continue;
        }
        if (value === '-G') {
            printsConfig = true;
            index += 1;
            continue;
        }
        if (value.startsWith('-')) {
            const takesValue = SSH_OPTS_WITH_VALUE.has(value);
            index += takesValue ? 2 : 1;
            continue;
        }
        break;
    }
    const host = tokens[index];
    if (printsConfig || host === undefined || host.startsWith('-')) {
        return { localPrefix: tokens.join(' '), remote: undefined };
    }
    // 主机名之后的本地重定向属于 ssh 进程本身，不能当成远端命令送给远端主机。
    const remoteTokens = [];
    const redirects = [];
    const restTokens = tokens.slice(index + 1);
    for (let k = 0; k < restTokens.length; k += 1) {
        const token = restTokens[k];
        if (!token.startsWith("'") && !token.startsWith('"') && LOCAL_REDIRECT_TOKEN.test(token)) {
            redirects.push(token);
            if (/^(?:\d*)?(?:>>?|<|<>|>\||&>>?|<<?)$/u.test(token) && k + 1 < restTokens.length) {
                redirects.push(restTokens[k + 1]);
                k += 1;
            }
            continue;
        }
        remoteTokens.push(token);
    }
    const rest = remoteTokens.join(' ').trim();
    const localTokens = [...tokens.slice(0, index + 1), ...redirects];
    return {
        localPrefix: localTokens.join(' '),
        remote: rest === '' ? undefined : rest,
    };
}
/**
 * 解析 scp/sftp/rsync 段：远端是 `host:path` 形式的 token，其余保留在本地部分。
 *
 * @param {string[]} tokens
 * @returns {{localPrefix: string, remote: string | undefined}}
 */
export function splitPathTokens(tokens) {
    const local = [];
    const remote = [];
    for (const token of tokens) {
        if (REMOTE_PATH_TOKEN.test(token))
            remote.push(token);
        else
            local.push(token);
    }
    return {
        localPrefix: local.join(' '),
        remote: remote.length === 0 ? undefined : remote.join(' '),
    };
}
/**
 * 拆一条 shell 文本，逐段返回本地部分与远端载荷。
 *
 * 无法静态确认结构（`$(…)`、反引号、`eval`、`bash -c`、`xargs`）或命令头不在远端族时，
 * 该段的远端载荷为空——规则层因此保持旧行为，不会因「以为是远端」而放过本地风险。
 *
 * @param {string} text shell 命令文本（多段用 `;`/`&&`/换行分隔）
 * @returns {{localText: string, remoteText: string, segments: Array<{raw: string, head: string, local: string, remote: string | undefined}>}}
 */
export function splitRemoteShell(text) {
    const source = String(text ?? '');
    const segments = [];
    const localParts = [];
    const remoteParts = [];
    for (const part of splitSegments(source)) {
        const segment = part.text;
        const trimmed = segment.trim();
        if (trimmed === '')
            continue;
        const tokens = tokenize(trimmed);
        const head = (tokens[0] ?? '').replace(/^["']|["']$/gu, '');
        let local = trimmed;
        let remote;
        if (head === 'sshpass') {
            const inner = tokens.find((token, index) => index > 0 && REMOTE_EXEC_HEADS.has(token));
            if (inner !== undefined)
                ({ localPrefix: local, remote } = splitSshTokens(tokens));
        }
        else if (REMOTE_EXEC_HEADS.has(head)) {
            ({ localPrefix: local, remote } = splitSshTokens(tokens));
        }
        else if (REMOTE_PATH_HEADS.has(head)) {
            ({ localPrefix: local, remote } = splitPathTokens(tokens));
        }
        if (UNPARSEABLE.test(trimmed)) {
            local = trimmed;
            remote = undefined;
        }
        segments.push({ raw: trimmed, head, local, remote });
        const rendered = remote === undefined ? local : `${local} <remote>`;
        localParts.push(part.separator === '' ? rendered : `${rendered} ${part.separator} `);
        if (remote !== undefined)
            remoteParts.push(remote);
    }
    return {
        localText: localParts.join('').trim(),
        remoteText: remoteParts.join(' ; '),
        segments,
    };
}
/**
 * 按 `;` / `&&` / `||` / 换行切段，尊重引号与转义。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitSegments(text) {
    const parts = [];
    let current = '';
    let quote = null;
    /** @param {string} separator */
    const push = (separator) => {
        parts.push({ text: current, separator });
        current = '';
    };
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (quote === "'") {
            current += ch;
            if (ch === "'")
                quote = null;
            continue;
        }
        if (quote === '"') {
            current += ch;
            if (ch === '\\' && i + 1 < text.length) {
                current += text[i + 1];
                i += 1;
                continue;
            }
            if (ch === '"')
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === ';' || ch === '\n') {
            push(ch.trim() === '' ? ';' : ch);
            continue;
        }
        if (ch === '&' && text[i + 1] === '&') {
            push('&&');
            i += 1;
            continue;
        }
        if (ch === '|' && text[i + 1] === '|') {
            push('||');
            i += 1;
            continue;
        }
        // `|`、`|&` 与作为命令分隔符的单个 `&`；`>&`/`&>` 属于重定向，不切段。
        if (ch === '|') {
            push(text[i + 1] === '&' ? '|&' : '|');
            if (text[i + 1] === '&')
                i += 1;
            continue;
        }
        if (ch === '&') {
            if (text[i + 1] === '>') {
                current += ch;
                continue;
            }
            if (text[i - 1] === '>') {
                current += ch;
                continue;
            }
            push('&');
            continue;
        }
        current += ch;
    }
    push('');
    return parts;
}
/**
 * 只取远端载荷文本（供规则层判断「远端到底要做什么」）。
 *
 * @param {string} text shell 命令文本
 * @returns {string} 远端载荷；没有远端命令时为空串
 */
export function remotePayloadOf(text) {
    return splitRemoteShell(text).remoteText;
}
/**
 * 去掉远端载荷最外层的一对引号（`'uptime'` / `"ls -l"`），让规则层按真实远端命令判定。
 * 只去掉完整包住整串的一对引号；内部引号原样保留。
 *
 * @param {string} text 远端载荷
 * @returns {string}
 */
export function remoteCommandOf(text) {
    const raw = String(text ?? '').trim();
    if (raw.length >= 2) {
        const first = raw[0];
        const last = raw[raw.length - 1];
        if (first === "'" && last === "'" && raw.indexOf("'", 1) === raw.length - 1) {
            return raw.slice(1, -1);
        }
        if (first === '"' && last === '"') {
            let count = 0;
            for (let i = 0; i < raw.length; i += 1) {
                if (raw[i] === '\\') {
                    i += 1;
                    continue;
                }
                if (raw[i] === '"')
                    count += 1;
            }
            if (count === 2)
                return raw.slice(1, -1);
        }
    }
    return raw;
}
/**
 * 只取本地化文本（远端载荷被替换为 `<remote>` 占位符）。
 *
 * @param {string} text shell 命令文本
 * @returns {string}
 */
export function localizeShellText(text) {
    return splitRemoteShell(text).localText;
}
