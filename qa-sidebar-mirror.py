"""Sync production TypeScript into the dedicated disposable sidebar checker.
The npm graph is deliberately excluded; source byte identity is verified by SHA-256.
Never changes production source or package metadata.
"""
from pathlib import Path
import hashlib
import json
root = Path(__file__).resolve().parent
mirror = root.parent / '_Seek Sidebar Typecheck'
assert mirror.exists() and (mirror / 'script.json').exists(), 'Create dedicated mirror first'
assert not (mirror / 'package.json').exists(), 'Mirror must not scan the protected npm graph'
manifest = {}
for source in sorted(root.rglob('*')):
    if source.is_file() and source.suffix in ('.ts', '.tsx'):
        relative = source.relative_to(root)
        assert not any(part.startswith('.') for part in relative.parts)
        destination = mirror / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        data = source.read_bytes()
        if not destination.exists() or destination.read_bytes() != data:
            destination.write_bytes(data)
        assert destination.read_bytes() == data
        manifest[str(relative)] = hashlib.sha256(data).hexdigest()
result = {'suite': 'sidebar-typecheck-source-integrity', 'files': len(manifest), 'byte_identical': True, 'npmGraphChecked': False, 'hashes': manifest}
report = root / 'SIDEBAR-TYPECHECK-MANIFEST.json'
report.write_text(json.dumps(result, ensure_ascii=False, indent=2))
print(json.dumps({key: value for key, value in result.items() if key != 'hashes'}))
