"""Subset the self-hosted Desktop webfonts down to the characters this UI needs.

Inputs (FONT_SOURCE_DIR or <repo>/downloads/fonts):
  notosanssc-<weight>.woff2     @fontsource/noto-sans-sc 5.3.0     (OFL-1.1)
  cand-zhimangxing.woff2        @fontsource/zhi-mang-xing 5.3.0    (OFL-1.1)
  zcoolxiaowei-400.woff2        @fontsource/zcool-xiaowei 5.3.0    (OFL-1.1)
  charset.txt                   produced by scripts/build-font-charset.mjs

Outputs (web/public/fonts/):
  yaoling-ui-{400,500,600}.woff2   UI       = Noto Sans SC + Noto Sans SC latin
  yaoling-brand.woff2              wordmark = 钟齐志莽行书 Zhi Mang Xing
  yaoling-display-700.woff2        display  = ZCOOL XiaoWei (page/hero title)

Run:  python scripts/build-fonts.py
"""
import os
import tempfile
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.merge import Merger
from fontTools.subset import main as subset_main

ROOT = Path(__file__).resolve().parents[1]
DL = Path(os.environ.get("FONT_SOURCE_DIR") or (ROOT.parent / "downloads" / "fonts"))
OUT = ROOT / "public" / "fonts"

UI_WEIGHTS = {
    400: ("notosanssc-400.woff2", "notosanssc-latin-400.woff2"),
    500: ("notosanssc-500.woff2", "notosanssc-latin-400.woff2"),
    600: ("notosanssc-700.woff2", "notosanssc-latin-400.woff2"),  # 600 renders from the 700 master, restyled by weight
}
# Wordmark face: a 行书 with 笔势 and 锋芒. Subset it to the brand chars only.
BRAND_CHARS = "曜境StageDesk"
BRAND_SRC = "cand-zhimangxing.woff2"
DISPLAY_SRC = "zcoolxiaowei-400.woff2"


def cmap_of(path):
    font = TTFont(path)
    return set(font.getBestCmap().keys())


def merge_sources(paths, dest):
    """Merge latin + CJK masters into one workable face, keeping cmaps intact."""
    merger = Merger()
    font = merger.merge(list(paths))
    drop = {"DSIG", "meta", "FFTM", "PfEd", "TeX"}
    for tag in list(font.keys()):
        if tag in drop:
            del font[tag]
    font.save(dest)
    return font


def subset(src, dest, charset_path, flavour, keep_features, text=None):
    args = [
        str(src),
        f"--output-file={dest}",
        f"--flavor={flavour}",
    ]
    if text is not None:
        args.append(f"--text={text}")
    else:
        args.append(f"--text-file={charset_path}")
    args += [
        "--layout-features=" + (",".join(keep_features) if keep_features else ""),
        "--no-hinting",
        "--desubroutinize",
        "--drop-tables+=DSIG,meta",
        "--name-IDs=*",
        "--notdef-outline",
        "--recalc-bounds",
        "--no-subset-tables+=FFTM",
    ]
    rc = subset_main(args)
    if rc not in (0, None):
        raise SystemExit(f"subset failed for {dest}: {rc}")


def main():
    os.makedirs(OUT, exist_ok=True)
    charset_path = os.path.join(DL, "charset.txt")
    if not os.path.exists(charset_path):
        raise SystemExit("charset.txt missing - run scripts/build-font-charset.mjs first")
    wanted = set(open(charset_path, encoding="utf-8").read())

    tmp = tempfile.mkdtemp(prefix="stagedesk-fonts-")
    report = []

    for weight, sources in UI_WEIGHTS.items():
        merged = os.path.join(tmp, f"ui-{weight}.ttf")
        faces = [os.path.join(DL, s) for s in sources]
        if len(faces) == 2:
            merge_sources(faces, merged)
            src = merged
        else:
            src = faces[0]
        # Report the coverage the merge actually produced.
        covered = cmap_of(src)
        missing = sorted(ord(c) for c in wanted if ord(c) not in covered)
        dest = os.path.join(OUT, f"yaoling-ui-{weight}.woff2")
        subset(src, dest, charset_path, "woff2",
               ["kern", "liga", "clig", "calt", "ccmp", "locl", "mark", "mkmk",
                "palt", "halt", "vert", "vrt2", "tnum", "zero", "frac", "case"])
        report.append((f"yaoling-ui-{weight}.woff2", os.path.getsize(dest), len(missing)))

    disp_src = os.path.join(DL, DISPLAY_SRC)
    covered = cmap_of(disp_src)
    missing = sorted(ord(c) for c in wanted if ord(c) not in covered)
    dest = os.path.join(OUT, "yaoling-display-700.woff2")
    subset(disp_src, dest, charset_path, "woff2", [])
    report.append(("yaoling-display-700.woff2", os.path.getsize(dest), len(missing)))

    # Wordmark: brand chars only. Small enough to inline, but kept as its own
    # file so the display face can change without touching the mark.
    brand_src = os.path.join(DL, BRAND_SRC)
    brand_covered = cmap_of(brand_src)
    brand_missing = [c for c in BRAND_CHARS if ord(c) not in brand_covered]
    brand_dest = os.path.join(OUT, "yaoling-brand.woff2")
    subset(brand_src, brand_dest, None, "woff2", [], text=BRAND_CHARS)
    report.append(("yaoling-brand.woff2", os.path.getsize(brand_dest), len(brand_missing)))

    for name, size, miss in report:
        print(f"{name:32s} {size/1024:8.1f} KB   chars not in source: {miss}")
    # Which characters fell outside the display face - the display subset only
    # has to cover brand/hero copy, so this number should stay small.
    disp_out = TTFont(dest)
    disp_cmap = set(disp_out.getBestCmap().keys())
    brand = {ord(c) for c in "曜境StageDesk今天想创作什么"}
    print("display covers brand+hero chars:", brand <= disp_cmap, sorted(chr(c) for c in brand - disp_cmap))

    brand_out = TTFont(brand_dest)
    brand_cmap = set(brand_out.getBestCmap().keys())
    print("wordmark covers brand:", {c: (ord(c) in brand_cmap) for c in BRAND_CHARS})


if __name__ == "__main__":
    main()
