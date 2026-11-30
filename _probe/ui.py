import re, io, sys

x = io.open(sys.argv[1], encoding='utf-8').read()
for t, b, cls, rid in re.findall(r'<node[^>]*text="([^"]*)"[^>]*resource-id="([^"]*)"[^>]*class="([^"]*)"[^>]*bounds="([^"]*)"', x):
    if t.strip():
        print(repr(t), rid, cls, b)
