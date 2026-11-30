import re, subprocess, sys

subprocess.run(['adb', 'pull', sys.argv[1], sys.argv[2]], capture_output=True)
x = open(sys.argv[2], encoding='utf-8').read()
for m in re.finditer(r'<node([^>]*)/>', x):
    a = m.group(1)
    rid = (re.search(r'resource-id="([^"]*)"', a) or [None, ''])[1]
    b = (re.search(r'bounds="([^"]*)"', a) or [None, ''])[1]
    t = (re.search(r'text="([^"]*)"', a) or [None, ''])[1]
    c = (re.search(r'clickable="([^"]*)"', a) or [None, 'false'])[1]
    if rid:
        print(repr(rid), b, c, repr(t))
