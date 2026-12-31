"""Build the standalone Windows x64 D200 installer from this checkout and ../ulanzi."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import tomllib
import zipfile

here = Path(__file__).resolve().parent
root = here.parents[1]
deck = root.parent / 'ulanzi'
out = root / 'dist' / 'ulanzi-windows'
out.mkdir(parents=True, exist_ok=True)
nsis = Path(os.environ.get('NSISDIR', Path.home() / 'Library/Caches/electron-builder/nsis/nsis-3.0.4.1'))
runtime = [dict(name='Python 3.12.10 x64',
                url='https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',
                sha256='4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3')]
lock = tomllib.loads((deck / 'uv.lock').read_text())
for name in ('hidapi', 'pillow'):
    package = next(p for p in lock['package'] if p['name'] == name)
    wheel = next(w for w in package['wheels'] if w['url'].endswith('cp312-cp312-win_amd64.whl'))
    runtime.append(dict(name=name, url=wheel['url'], sha256=wheel['hash'].removeprefix('sha256:')))
(out / 'runtime.json').write_text(json.dumps(runtime, indent=2))
for filename in ('install.ps1', 'setup.nsi'):
    shutil.copyfile(here / filename, out / filename)
shutil.copyfile(root / 'build' / 'icon.ico', out / 'icon.ico')
with zipfile.ZipFile(out / 'controller.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
    for filename in ('app.py', 'bridge_client.py', 'd200_driver.py', 'dictation.py', 'input_controls.py', 'renderer.py'):
        archive.write(deck / filename, filename)
    archive.write(out / 'icon.ico', 'icon.ico')
    archive.write(here / 'clear.ps1', 'ulanzi-windows/clear.ps1')
    entry = (here.parent / 'ulanzi_board.py').read_text()
    entry = '\n'.join(line for line in entry.splitlines() if not line.startswith('sys.path.insert(')) + '\n'
    compile(entry, 'ulanzi_board.py', 'exec')
    archive.writestr('ulanzi_board.py', entry)
digest = hashlib.sha256((out / 'controller.zip').read_bytes() + (out / 'runtime.json').read_bytes()).hexdigest()[:10]
subprocess.run([str(nsis / 'mac/makensis'), '-V2', '-DBUILD_ID=' + digest, 'setup.nsi'],
               cwd=out, env={**os.environ, 'NSISDIR': str(nsis)}, check=True)
