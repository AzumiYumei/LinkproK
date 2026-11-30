import re, io, sys

x = io.open(sys.argv[1], encoding='utf-8').read()
for m in re.finditer(r'<node[^>]*?text="([^"]*)"[^>]*?bounds="([^"]*)"[^>]*?/>', x):
    pass
for m in re.finditer(r'<node([^>]*)/>', x):
    a = m.group(1)
    t = (re.search(r'text="([^"]*)"', a) or [None, ''])[1]
    c = (re.search(r'clickable="([^"]*)"', a) or [None, 'false'])[1]
    b = (re.search(r'bounds="([^"]*)"', a) or [None, ''])[1]
    if c == 'true':
        print('CLICK', b, repr(t))
