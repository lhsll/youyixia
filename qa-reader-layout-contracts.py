"""Static lifecycle checks only; not a native WebView interaction test."""
from pathlib import Path
import json
root=Path(__file__).resolve().parent
source=(root/'mail-content.tsx').read_text()
layout=(root/'rich-layout.ts').read_text()
checks=[]
def check(value,name):
    assert value,name
    checks.append(name)
check('if (useFinal) finalRequested = false' in source,'consume deadline rather than permanently latch it')
check(source.index('if (useFinal) finalRequested = false') < source.index('const layout = richLayout(await current.callAsyncJavaScript'),'consume before asynchronous probe')
check('if (alive && finalRequested && !useFinal) void check(true)' in source,'queued final probe still runs after active ordinary check')
check('}, 12000)' in source and 'current.stopLoading()' in source,'initial load remains bounded')
check("if (node.tagName === 'DETAILS' && !node.open) return true" in layout,'every closed ancestor defers image')
check("image.hasAttribute('src') && !isDeferredImage(image) && !image.complete" in layout,'deferred images do not keep initial polling alive')
print(json.dumps({'suite':'reader-layout-lifecycle-contracts','passed':True,'assertions':len(checks),'kind':'static'},ensure_ascii=False))
