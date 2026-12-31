"""Check a solid LZMA NSIS bundle and compare embedded files to the staged build."""
from pathlib import Path
import hashlib
import lzma
import struct
import sys
import zlib

stage = Path(sys.argv[1])
exe = stage / "Legal-Terminal-Ulanzi-Tasks-x64.exe"
data = exe.read_bytes()
assert data[:2] == b'MZ'
start = data.index(b'NullsoftInst') - 8
assert start + struct.unpack_from('<I', data, start + 24)[0] == len(data)
assert zlib.crc32(memoryview(data)[512:-4]) == struct.unpack_from('<I', data, len(data)-4)[0]
props, size = struct.unpack_from('<BI', data, start + 28)
assert props == 0x5d
decoder = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[
    dict(id=lzma.FILTER_LZMA1, dict_size=size, lc=3, lp=0, pb=2)])
payload = decoder.decompress(memoryview(data)[start+33:-4])
chunks = set()
pos = 0
while pos < len(payload):
    n = struct.unpack_from('<I', payload, pos)[0]
    pos += 4
    chunk = memoryview(payload)[pos:pos+n]
    if pos == 4:
        assert '리걸터미널과 울란지 작업 탭 설치'.encode('utf-16le') in chunk.tobytes()
        assert 'Legal Terminal + Ulanzi'.encode('utf-16le') in chunk.tobytes()
    chunks.add(hashlib.sha256(chunk).digest())
    pos += n
assert pos == len(payload)
files = 0
for root in (stage/'artifacts/win-unpacked', stage/'deck'):
    for path in root.rglob('*'):
        if not path.is_file():
            continue
        blob = path.read_bytes()
        assert hashlib.sha256(blob).digest() in chunks, path
        if path.name in ('legal-terminal.exe', 'python.exe', 'claude.exe') or path.suffix in ('.node', '.pyd'):
            pe = struct.unpack_from('<I', blob, 60)[0]
            assert blob[pe:pe+6] == b'PE\0\0\x64\x86', path
        files += 1
print('NSIS CRC, Korean text, x64 binaries and', files, 'embedded files verified')
print('SHA256', hashlib.sha256(data).hexdigest())
