import zipfile,re,sys
p=sys.argv[1]
z=zipfile.ZipFile(p)
pat=re.compile(rb'[a-z0-9.\-]{4,60}appsflyer[a-z0-9.\-/]{0,40}',re.I)
pat2=re.compile(rb'kywyam[a-z0-9.\-/]{0,40}',re.I)
hits=set()
for n in z.namelist():
    if n.endswith('.dex') or n.endswith('.xml') or n.endswith('.json') or n.endswith('.properties'):
        try: d=z.read(n)
        except Exception: continue
        for m in pat.findall(d): hits.add(m.decode('latin1'))
        for m in pat2.findall(d): hits.add(m.decode('latin1'))
for h in sorted(hits)[:200]: print(h)
