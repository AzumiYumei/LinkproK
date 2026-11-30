import re,sys,html
p=r"D:\project\ASeries\outputs\ctv-vta-evidence-20261123\成功基线交付\CTV_VTA成功基线案例.html"
s=open(p,encoding="utf-8").read()
# drop style/script
s=re.sub(r"<(style|script)[^>]*>.*?</\1>","",s,flags=re.S)
s=re.sub(r"<br\s*/?>","\n",s)
s=re.sub(r"</(p|h1|h2|h3|h4|li|tr|div|details|summary|pre)>","\n",s)
s=re.sub(r"<[^>]+>","",s)
s=html.unescape(s)
s=re.sub(r"\n{3,}","\n\n",s)
open(r"D:\project\LinkproK\_probe\baseline.txt","w",encoding="utf-8").write(s)
print(len(s))
