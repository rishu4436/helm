#!/usr/bin/env python3
"""Contact sheet of simulator screenshots: contact-sheet.py <dir> <out.jpg> [cols]"""
import sys, os
from PIL import Image, ImageDraw, ImageFont
d, out = sys.argv[1], sys.argv[2]; cols = int(sys.argv[3]) if len(sys.argv) > 3 else 5
fs = sorted(f for f in os.listdir(d) if f.endswith('.png'))
tw, th, lab = 480, 240, 22
rows = (len(fs) + cols - 1) // cols
sheet = Image.new('RGB', (cols * (tw + 8) + 8, rows * (th + lab + 8) + 8), (24, 26, 30))
try: font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 14)
except Exception: font = ImageFont.load_default()
dr = ImageDraw.Draw(sheet)
for i, f in enumerate(fs):
    x, y = 8 + (i % cols) * (tw + 8), 8 + (i // cols) * (th + lab + 8)
    sheet.paste(Image.open(os.path.join(d, f)).convert('RGB').resize((tw, th), Image.LANCZOS), (x, y + lab))
    dr.text((x + 2, y + 3), f[:-4], fill=(245, 165, 36), font=font)
sheet.save(out, quality=88); print(out, len(fs), 'screens')
