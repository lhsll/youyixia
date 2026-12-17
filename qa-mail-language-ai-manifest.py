"""Read-only source/mirror integrity check; no runtime settings or mail IO."""
from pathlib import Path
import hashlib
import json
import sys
root = Path(__file__).parent
mirror = Path(sys.argv[1]) if len(sys.argv) > 1 else root.parent.parent / 'scripting-agent' / 'workspace' / 'seek-mail-language-ai-20261207' / 'typecheck-source'
names = ['mail-language-assistant.ts', 'mail-language-core.ts', 'mail-language-service.ts', 'mail-language-runtime.ts', 'mail-language-settings.tsx', 'mail-language-ui.tsx', 'mail-language-speech.ts', 'mail-language-preferences.ts', 'spark-theme.ts']
hashes = {}
for name in names:
    source = (root / name).read_bytes()
    assert source == (mirror / name).read_bytes(), 'mirror source differs: ' + name
    hashes[name] = hashlib.sha256(source).hexdigest()
print(json.dumps({'suite': 'mail-language-ai-source-mirror-integrity', 'files': len(names), 'byte_identical': True, 'hash_algorithm': 'SHA-256', 'hashes': hashes}, ensure_ascii=False))
