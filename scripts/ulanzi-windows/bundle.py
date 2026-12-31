"""Package a staged artifacts/win-unpacked and the Windows D200 controller together.

Run python3 bundle.py <stage> after electron-builder --win dir --x64.
"""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

here = Path(__file__).resolve().parent
deck = here.parents[2] / 'ulanzi'
stage = Path(sys.argv[1]).resolve()
app = stage / 'artifacts/win-unpacked'
target = stage / 'deck'
nsis = Path(os.environ.get('NSISDIR', Path.home() / 'Library/Caches/electron-builder/nsis/nsis-3.0.4.1'))
if not (app / 'legal-terminal.exe').is_file() or not (app / 'resources/app.asar').is_file():
    raise SystemExit('Missing unpacked Windows app')

# Run the Windows deck packager in isolation to reuse its exact runtime pins and file list.
with tempfile.TemporaryDirectory() as temp:
    src = Path(temp)
    for file in [*deck.glob('*.py'), deck / 'uv.lock']:
        shutil.copyfile(file, src / file.name)
    shutil.copytree(deck / 'windows', src / 'windows')
    subprocess.run([sys.executable, str(src / 'windows/build.py')], check=True)
    output = src / 'dist/ulanzi-windows-active-cases'
    runtime = stage / 'runtime'
    runtime.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=stage) as work:
        files = Path(work)
        for item in json.loads((output / 'runtime.json').read_text()):
            archive = runtime / item['url'].rsplit('/', 1)[1]
            if not archive.exists():
                subprocess.run(['curl', '-fLsS', '--retry', '2', '-o', str(archive), item['url']], check=True)
            if hashlib.sha256(archive.read_bytes()).hexdigest() != item['sha256']:
                raise SystemExit(f'Runtime checksum mismatch: {archive.name}')
            with zipfile.ZipFile(archive) as z:
                z.extractall(files)
        with zipfile.ZipFile(output / 'controller.zip') as z:
            z.extractall(files)
        shutil.copyfile(here / 'launch.py', files / 'launch.py')
        files.rename(target)

# Uninstall only the files we shipped. Leave case data, settings and other apps intact.
with (stage / 'remove-files.nsh').open('w', encoding='utf-8') as stream:
    for src, name in [(app, 'app'), (target, 'deck')]:
        for file in sorted(src.rglob('*'), reverse=True):
            path = file.relative_to(src).as_posix().replace('/', chr(92)).replace('$', '$$')
            op = 'Delete' if file.is_file() else 'RMDir'
            print(f'{op} "$INSTDIR\\{name}\\{path}"', file=stream)
        print(f'RMDir "$INSTDIR\\{name}"', file=stream)
shutil.copyfile(here / 'bundle.nsi', stage / 'bundle.nsi')
shutil.copyfile(deck / 'windows/icon.ico', stage / 'icon.ico')
subprocess.run([str(nsis / 'mac/makensis'), '-V3', 'bundle.nsi'], cwd=stage,
               env={**os.environ, 'NSISDIR': str(nsis)}, check=True)
