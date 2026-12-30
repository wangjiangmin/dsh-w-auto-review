/**
 * src/review/wsl.ts —— 迁移自旧 lib/review.js（777-793, 906-996）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

import { execFile } from 'node:child_process';

/**
 * 把 WSL 里的 POSIX 绝对路径映射成宿主可读的 UNC 路径。
 *
 * WSL 会话下 `ctx.workingDirectory` 是 `\\wsl.localhost\<distro>\home\...`，
 * 而命令里写的却是 `/home/...`；直接 `path.resolve` 会拼成 `C:\home\...`，
 * 于是「脚本明明存在却读不到」——这是实测踩到的真实盲区。
 *
 * @param {string} target POSIX 绝对路径（`/home/...`）
 * @param {string} cwd 当前工作目录（WSL 会话为 UNC）
 * @returns {string | undefined} UNC 路径；cwd 不是 WSL UNC 时返回 undefined
 */
export function wslDistroOf(cwd) {
    const text = String(cwd ?? '');
    const lower = text.toLowerCase();
    for (const prefix of ['\\\\wsl.localhost\\', '\\\\wsl$\\']) {
        if (lower.startsWith(prefix.toLowerCase())) {
            const rest = text.slice(prefix.length);
            const cut = rest.search(/[\\/]/u);
            return cut === -1 ? rest : rest.slice(0, cut);
        }
    }
    return undefined;
}
export function wslUncPathOf(target, cwd) {
    if (typeof target !== 'string' || !target.startsWith('/'))
        return undefined;
    const distro = wslDistroOf(cwd);
    if (distro === undefined || distro === '')
        return undefined;
    const rest = target.slice(1).split('/').join('\\');
    return '\\\\wsl.localhost\\' + distro + '\\' + rest;
}
/** WSL 兜底读取脚本正文时的最大字节数（超过部分不参与哈希）。 */
export const WSL_SCRIPT_MAX_BYTES = 1000000;
/**
 * 把 \`\\wsl.localhost\<发行版>\<Linux 路径>\`（或 \`\\wsl$\...\`）拆成发行版与 Linux 绝对路径。
 * @param {string} uncPath
 * @returns {{distro: string, linuxPath: string} | undefined}
 */
export function parseWslUncPath(uncPath) {
    if (typeof uncPath !== 'string' || uncPath === '')
        return undefined;
    const BS = String.fromCharCode(92);
    const lower = uncPath.toLowerCase();
    let rest;
    for (const host of ['wsl.localhost', 'wsl$']) {
        const prefix = BS + BS + host + BS;
        if (lower.startsWith(prefix.toLowerCase())) {
            rest = uncPath.slice(prefix.length);
            break;
        }
    }
    if (rest === undefined)
        return undefined;
    const cut = rest.indexOf(BS);
    const slashCut = rest.indexOf('/');
    const at = cut === -1 ? slashCut : slashCut === -1 ? cut : Math.min(cut, slashCut);
    const distro = at === -1 ? rest : rest.slice(0, at);
    if (distro === '')
        return undefined;
    const tail = at === -1 ? '' : rest.slice(at + 1);
    const parts = tail.split(BS).join('/').split('/').filter((part) => part !== '');
    return { distro, linuxPath: '/' + parts.join('/') };
}
/**
 * 同一条 Linux 路径的两种 Windows UNC 前缀（`\\wsl.localhost\` 与 `\\wsl$\`）。
 * v0.7.2（A2）：会话 cwd 与命令可能分别写这两种前缀，读取失败时另一种要能兜底。
 * @param {{distro: string, linuxPath: string}} unc
 * @returns {string[]}
 */
export function wslUncCandidatesOf(unc) {
    const BS = String.fromCharCode(92);
    const tail = unc.linuxPath.slice(1).split('/').join(BS);
    return ['wsl.localhost', 'wsl$'].map((host) => BS + BS + host + BS + unc.distro + BS + tail);
}
/**
 * 在发行版内执行一条只读命令并返回 stdout。
 * @returns {Promise<Buffer | undefined>} 失败（无 wsl.exe、超时、退出码非 0）返回 undefined
 */
export function runWsl(distro, argv, maxBytes) {
    return new Promise((resolve) => {
        execFile('wsl.exe', ['-d', distro, '--', ...argv], {
            encoding: 'buffer',
            maxBuffer: Math.max(Number(maxBytes) || 0, 65536),
            timeout: 5000,
            windowsHide: true,
        }, (error, stdout) => {
            if (error !== null && error !== undefined) {
                resolve(undefined);
                return;
            }
            resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8'));
        });
    });
}
/** 兜底：用 \`wsl.exe -d <发行版> -- cat <路径>\` 读正文（9P/UNC 读取失败时）。 */
export async function defaultWslCat(unc, maxBytes) {
    return await runWsl(unc.distro, ['cat', unc.linuxPath], maxBytes);
}
/** 兜底：用 \`wsl.exe -d <发行版> -- test -f <路径>\` 判断文件是否真实存在。 */
export async function defaultWslExists(unc) {
    return await new Promise((resolve) => {
        execFile('wsl.exe', ['-d', unc.distro, '--', 'test', '-f', unc.linuxPath], {
            windowsHide: true,
            timeout: 5000,
        }, (error) => {
            if (error === null || error === undefined) {
                resolve(true);
                return;
            }
            resolve(error.code === 1 ? false : undefined);
        });
    });
}
