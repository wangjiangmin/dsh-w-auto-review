/**
 * src/review/assembler.ts —— 迁移自旧 lib/review.js（1690-1740）。
 * 与旧实现逐行等价（t5）：判定链路的运行时行为、中文文案与错误码以旧实现为唯一口径，
 * 不要顺手「优化」——文案与阈值同时是审计面板与测试的断言目标。
 */

/**
 * 最小块组装器：实现与宿主 `BlockAssembler` 相同的 `push(chunk)` / `blocks()` 语义。
 * 只覆盖审查需要的块类型（reasoning / text）。
 */
export class MiniAssembler {
    /** 已开块：index → 文本，按 `index` 排序后由 `blocks()` 输出 */
    declare _blocks: Array<{ index: number, type: string, text: string }>
    /** `index` → `_blocks` 下标 */
    declare _positions: Map<number, number>
    /** 下一个未使用的块序号 */
    declare _sequence: number
    constructor() {
        /** @type {Array<{index: number, type: string, text: string}>} */
        this._blocks = [];
        /** @type {Map<number, number>} index → _blocks 下标 */
        this._positions = new Map();
        this._sequence = 0;
    }
    /**
     * @param {any} chunk 宿主 StreamChunk
     * @returns {void}
     */
    push(chunk) {
        if (chunk === null || typeof chunk !== 'object')
            return;
        /** @type {string} */
        const type = typeof chunk.type === 'string' ? chunk.type : '';
        if (type === 'block-start') {
            const index = Number.isInteger(chunk.index) ? chunk.index : this._sequence;
            const blockType = typeof chunk.blockType === 'string' ? chunk.blockType : 'text';
            this._positions.set(index, this._blocks.length);
            this._blocks.push({ index, type: blockType, text: '' });
            this._sequence = Math.max(this._sequence, index + 1);
            return;
        }
        if (type === 'text-delta' || type === 'reasoning-delta' || type === 'delta') {
            const index = Number.isInteger(chunk.index) ? chunk.index : Math.max(0, this._sequence - 1);
            const position = this._positions.get(index) ?? this._ensureBlock(index, type === 'reasoning-delta' ? 'reasoning' : 'text');
            const delta = typeof chunk.text === 'string' ? chunk.text : (typeof chunk.delta === 'string' ? chunk.delta : '');
            this._blocks[position].text += delta;
            return;
        }
        if (type === 'block-end') {
            const index = Number.isInteger(chunk.index) ? chunk.index : Math.max(0, this._sequence - 1);
            const position = this._positions.get(index) ?? this._ensureBlock(index, 'text');
            const block = chunk.block;
            if (block !== null && typeof block === 'object') {
                if (typeof block.type === 'string')
                    this._blocks[position].type = block.type;
                if (typeof block.text === 'string')
                    this._blocks[position].text = block.text;
            }
            return;
        }
        // finish 等终止块不参与内容组装
    }
    /**
     * @param {number} index
     * @param {string} blockType
     * @returns {number} _blocks 下标
     */
    _ensureBlock(index, blockType) {
        this._positions.set(index, this._blocks.length);
        this._blocks.push({ index, type: blockType, text: '' });
        this._sequence = Math.max(this._sequence, index + 1);
        return this._blocks.length - 1;
    }
    /**
     * @returns {Array<{type: string, text: string}>}
     */
    blocks() {
        return this._blocks
            .slice()
            .sort((a, b) => a.index - b.index)
            .map((block) => ({ type: block.type, text: block.text }));
    }
}
/** @type {Function | null | undefined} undefined = 未解析；null = 宿主不可用 */
let assemblerImpl: any;
/**
 * 构造块组装器：优先宿主 `@deepseek-ai/dsh-llm` 的 BlockAssembler，失败回退 MiniAssembler。
 * （该包在 profile 里由宿主提供，测试环境通常解析失败，属预期。）
 * @returns {Promise<{push: (chunk: any) => void, blocks: () => Array<{type: string, text: string}>}>}
 */
export async function createAssembler() {
    if (assemblerImpl === undefined) {
        // 该包由宿主在 profile 内提供，插件不依赖其导出面（同 limits.ts 的理由），
        // 故用间接说明符，编译期不解析；运行期取不到即走下面的 catch 回退。
        const hostLlmModule = '@deepseek-ai/dsh-llm';
        try {
            const mod = await import(hostLlmModule);
            const candidate = mod?.BlockAssembler ?? mod?.default?.BlockAssembler;
            assemblerImpl = typeof candidate === 'function' ? candidate : null;
        }
        catch {
            assemblerImpl = null;
        }
    }
    if (typeof assemblerImpl === 'function') {
        try {
            const instance = new assemblerImpl();
            if (typeof instance?.push === 'function' && typeof instance?.blocks === 'function') {
                return instance;
            }
        }
        catch {
            // 宿主 assembler 构造失败也回退
        }
    }
    return new MiniAssembler();
}
