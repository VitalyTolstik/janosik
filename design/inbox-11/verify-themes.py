import hashlib
import json
from pathlib import Path

here = Path("design/inbox-11")
hashes = {}
for path in sorted(here.glob("*.png")):
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    hashes[path.name] = digest
    parts = path.stem.split("-")
    state, width, theme, lang = parts[-4:]
    counterpart = here / f"{state}-{width}-{'light' if theme == 'dark' else 'dark'}-{lang}.png"
    if theme == "dark":
        if hashes.get(counterpart.name) == digest:
            print("IDENTICAL", path.name, counterpart.name)
        else:
            print("distinct", path.name, counterpart.name)

try:
    from PIL import Image
except ImportError:
    print("PIL not installed; skipping pixel sample")
else:
    samples = {}
    for name in [
        "deleted-1440-dark-en.png",
        "deleted-1440-light-en.png",
        "archived-390-dark-ru.png",
        "archived-390-light-ru.png",
    ]:
        image = Image.open(here / name).convert("RGB")
        samples[name] = image.getpixel((10, 200))
    print("pixel samples", samples)

measurements = json.loads((here / "measurements.json").read_text())
for capture in measurements["captures"]:
    if capture["width"] == 1440 and capture["lang"] == "en":
        print(
            capture["state"],
            capture["theme"],
            capture["htmlClasses"],
            capture["bodyBackground"],
            capture["surfaceBackground"],
            "cardLinks",
            capture["cardLinks"],
            "deleted",
            capture["cardDeleted"],
            "archived",
            capture["boardArchived"],
        )
print("captures", len(measurements["captures"]), "console", len(measurements["consoleErrors"]))
