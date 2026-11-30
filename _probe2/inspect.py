import json, sys
d = json.load(open(sys.argv[1], encoding='utf-8-sig'))
for k, v in d.items():
    if isinstance(v, (dict, list)):
        print(k, type(v).__name__, len(v))
    else:
        print(k, '=', str(v)[:160])
