"""Disposable exact-source dependency mirror; never changes production TS or npm metadata."""
from pathlib import Path
import hashlib
import json
import re
import sys
root = Path(__file__).resolve().parent
base = root.parent.parent
archive = base / 'scripting-agent' / 'workspace' / 'seek-mail-chat-complete-20261207'
mirror = root.parent / '_Seek Mail Assistant Check'
archive.mkdir(parents=True, exist_ok=True)
mirror.mkdir(parents=True, exist_ok=True)
metadata = {'name': '_Seek Mail Assistant Check', 'icon': 'checkmark.shield', 'color': '#3478F6', 'runInApp': True, 'version': '1.0.0', 'description': 'Disposable exact-source offline typecheck; no npm graph.'}
(mirror / 'script.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2))
assert not (mirror / 'package.json').exists(), 'npm graph must stay outside isolated check'
roots = ['index.tsx', 'qa-mail-chat-tests.ts', 'qa-mail-chat-source-tests.ts', 'qa-mail-chat-folders-tests.ts', 'qa-mail-chat-action-proposals-tests.ts', 'qa-mail-chat-action-executor-tests.ts', 'qa-mail-chat-preview.tsx', 'qa-microsoft-tests.ts']
if '--production-only' in sys.argv:
    roots = ['index.tsx']
queue = [root / name for name in roots]
visited = set()
pattern = re.compile(r'(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)[\'\"](\.[^\'\"]+)[\'\"]')
while queue:
    source = queue.pop()
    assert source.exists(), f'missing source: {source.name}'
    if source in visited:
        continue
    visited.add(source)
    for specifier in pattern.findall(source.read_text()):
        target = source.parent / specifier
        candidates = [target, target.with_suffix('.ts'), target.with_suffix('.tsx'), target / 'index.ts', target / 'index.tsx']
        resolved = next((path.resolve() for path in candidates if path.is_file() and path.suffix in ('.ts', '.tsx')), None)
        assert resolved is not None, f'unresolved local import {source.name}: {specifier}'
        assert resolved.is_relative_to(root), f'import outside project: {source.name}'
        queue.append(resolved)
hashes = {}
for source in sorted(visited):
    relative = source.relative_to(root)
    data = source.read_bytes()
    for destination in [mirror / relative, archive / 'typecheck-source' / relative]:
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
        assert destination.read_bytes() == data
    hashes[str(relative)] = hashlib.sha256(data).hexdigest()
manifest = {'suite': 'mail-chat-complete-typecheck-source-integrity', 'files': len(hashes), 'roots': roots, 'byte_identical': True, 'npmGraphChecked': False, 'mirror': str(mirror), 'hashes': hashes}
(archive / 'TYPECHECK-MANIFEST.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
print(json.dumps({key: value for key, value in manifest.items() if key != 'hashes'}, ensure_ascii=False))
