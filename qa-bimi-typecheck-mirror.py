"""Sync TS/TSX byte-identical into a previously created temporary typecheck project.
No package metadata is copied; this does not claim the original project's npm graph was checked.
Only writes to the dedicated _Seek BIMI Typecheck sandbox, never production files.
"""
from pathlib import Path
import hashlib
import json
root=Path(__file__).resolve().parent
mirror=root.parent/'_Seek BIMI Typecheck'
assert mirror.exists() and (mirror/'script.json').exists(), 'Create dedicated mirror first'
manifest={}
for source in sorted(root.rglob('*')):
    if source.is_file() and source.suffix in ('.ts','.tsx'):
        relative=source.relative_to(root)
        assert not any(part.startswith('.') for part in relative.parts)
        destination=mirror/relative
        destination.parent.mkdir(parents=True,exist_ok=True)
        data=source.read_bytes()
        if not destination.exists() or destination.read_bytes()!=data:
            destination.write_bytes(data)
        assert destination.read_bytes()==data
        manifest[str(relative)]=hashlib.sha256(data).hexdigest()
(mirror/'bimi-typecheck-manifest.json').write_text(json.dumps({'algorithm':'SHA-256','files':len(manifest),'byte_identical':True,'hashes':manifest},ensure_ascii=False,indent=2))
print(json.dumps({'suite':'bimi-typecheck-mirror-integrity','files':len(manifest),'byte_identical':True}))
