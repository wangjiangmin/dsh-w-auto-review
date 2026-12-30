import sys
import numpy as np
from PIL import Image

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

SRC = 'docs/images/AI审查插件-三图标-关闭-默认-无人值守-透明背景.png'


def ascii_art(mask, cols=44, rows=22, label=''):
    h, w = mask.shape
    img = Image.fromarray((mask * 255).astype('uint8')).resize((cols, rows), Image.LANCZOS)
    a = np.array(img)
    print(label, f'(src {w}x{h})')
    for r in range(rows):
        line = ''
        v = a[r]
        for c in range(cols):
            line += '#' if v[c] > 110 else ('+' if v[c] > 30 else '.')
        print('   ' + line)


im = Image.open(SRC).convert('RGBA')
arr = np.array(im)
mask = arr[:, :, 3] > 16
cols_mask = mask.any(axis=0)
segs = [(92, 629), (788, 1395), (1451, 2143)]
names = ['off', 'default', 'unsupervised']
for i, (x0, x1) in enumerate(segs):
    sub = mask[:, x0:x1 + 1]
    ys = np.where(sub.any(axis=1))[0]
    crop_mask = sub[ys.min():ys.max() + 1]
    ascii_art(crop_mask, label=f'== seg{i + 1} {names[i]} x[{x0},{x1}] y[{ys.min()},{ys.max()}]')

    # 裁切 + 正方形留白，输出 64x64（以及 128 供高分屏）
    box = im.crop((x0, int(ys.min()), x1 + 1, int(ys.max()) + 1))
    bw, bh = box.size
    side = max(bw, bh)
    pad = int(side * 0.06)
    canvas = Image.new('RGBA', (side + pad * 2, side + pad * 2), (0, 0, 0, 0))
    canvas.paste(box, ((canvas.width - bw) // 2, (canvas.height - bh) // 2), box)
    for size in (64, 128):
        out = canvas.resize((size, size), Image.LANCZOS)
        path = f'assets/icons/wjm-{names[i]}.png'
        out.save(path)
        print('   saved', path, out.size)