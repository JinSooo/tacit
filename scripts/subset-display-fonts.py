"""Refresh the iPhone display face in an environment with fonttools==4.69.1.

    python3 scripts/subset-display-fonts.py /path/to/NotoSerifSC[wght].ttf

Use the 2.003 source linked in ios/Tacit/Type/OFL-NotoSerifSC.txt.
The fixed calendar vocabulary below never includes the user's own records.
"""

from hashlib import sha256
from pathlib import Path
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont


def export(source, path, name, weight, chars):
    font = TTFont(source, recalcTimestamp=False)
    missing = set(chars) - set(map(chr, font.getBestCmap()))
    if missing:
        raise ValueError(f"Missing glyphs in source font for {name}: {missing}")
    options = subset.Options()
    options.name_IDs = ["*"]
    options.layout_features = ["ccmp", "locl", "kern", "tnum"]
    options.drop_tables += ["vhea", "vmtx", "VORG", "BASE", "DSIG"]
    task = subset.Subsetter(options)
    task.populate(text="".join(sorted(chars)))
    task.subset(font)
    font = instantiateVariableFont(font, {"wght": weight})
    # Keep copyright, version, vendor and license, then name each derivative.
    font["name"].names = [n for n in font["name"].names if n.nameID in (0, 5, 8, 9, 11, 13, 14)]
    names = {1: name, 2: "Regular", 3: "2.003;Tacit;" + name, 4: name, 6: name.replace(" ", "") + "-Regular"}
    for key, value in names.items():
        font["name"].setName(value, key, 3, 1, 1033)
    font["OS/2"].usWeightClass = weight
    if "STAT" in font:
        del font["STAT"]
    font.save(path)
    print(f"{name}: {len(font.getBestCmap())} glyphs, {path.stat().st_size:,} bytes")


def main(source):
    if sha256(source.read_bytes()).hexdigest() != "050080d9255a86808f2945bffac582b31ef32bc36411ce29563b4961670c66f9":
        raise SystemExit("Use the Noto Serif SC 2.003 variable font linked in the OFL notice.")
    calendar = set("0123456789 年月日周星期一二三四五六七八九十初正冬腊春夏秋闰说过的话，一天一页。这一天没有记录。")
    export(source, Path("ios/Tacit/Type/TacitPage.ttf"), "Tacit Page", 520, calendar)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
