import sys, io, os
root = sys.argv[1]
name = sys.argv[2]
url  = sys.argv[3] if len(sys.argv) > 3 else ''

def link(n):
    return ('<a href="%s">%s</a>' % (url, n)) if url else n

# 1) app.html — «عن التطبيق»
p = os.path.join(root, 'app.html')
s = io.open(p, encoding='utf-8').read()
anchor = """      '<div class="h2">حاجة تعرفها</div>' +"""
add = """      '<div class="h2">مين ورا التطبيق</div>' +
      '<div class="footnote">طق طق فكرته وشغله لصاحب المشروع، واتبنى واتطلق بمشاركة %s.</div>' +
""" % name
if 'مين ورا التطبيق' in s:
    print('app.html: already there')
else:
    assert s.count(anchor) == 1, 'about anchor not found'
    s = s.replace(anchor, add + anchor)
    io.open(p, 'w', encoding='utf-8').write(s)
    print('app.html: credit line added')

# 2) privacy.html — §4 access, §5 storage, footer credit
p = os.path.join(root, 'public/privacy.html')
s = io.open(p, encoding='utf-8').read()
old4 = """  <p>مفيش حد تاني. مفيش بيع ولا مشاركة بيانات مع شركات إعلانات، ومفيش إعلانات في التطبيق.</p>"""
new4 = """  <p>الشريك اللي بنى التطبيق معاه مفاتيح السيرفر وقاعدة البيانات، فبيقدر من الناحية التقنية يشوف ويعدّل بيانات التطبيق — بيانات الكباتن وصورهم، والمشاوير، وطلبات الأبونية — عشان يصلّح الأعطال ويشغّل التطبيق. ما بيستخدمهاش في حاجة تانية، وما بيشاركهاش مع حد.</p>
  <p>غير كده مفيش حد تاني بيشوف البيانات. مفيش بيع ولا مشاركة بيانات مع شركات إعلانات، ومفيش إعلانات في التطبيق.</p>"""
old5 = """  <p>البيانات بتتخزن على سيرفرات الاستضافة اللي التطبيق شغال عليها وقاعدة بياناتها. الوصول ليها مقصور على صاحب المشروع.</p>"""
new5 = """  <p>البيانات بتتخزن على سيرفرات الاستضافة اللي التطبيق شغال عليها وقاعدة بياناتها. الوصول ليها مقصور على صاحب المشروع، والشريك اللي بنى التطبيق للتشغيل والصيانة.</p>"""
oldf = """  <div class="foot">طق طق — تكاتك إسكندرية والبحيرة.</div>"""
newf = """  <p>التطبيق اتبنى واتطلق بمشاركة %s.</p>

  <div class="foot">طق طق — تكاتك إسكندرية والبحيرة.</div>""" % link(name)
for old, new, tag in ((old4, new4, '§4'), (old5, new5, '§5'), (oldf, newf, 'footer')):
    if new.split('\n')[0].strip() in s and tag != 'footer':
        print('privacy.html %s: already there' % tag); continue
    if tag == 'footer' and 'اتبنى واتطلق بمشاركة' in s:
        print('privacy.html footer: already there'); continue
    assert s.count(old) == 1, 'privacy anchor %s not found' % tag
    s = s.replace(old, new)
    print('privacy.html %s: patched' % tag)
io.open(p, 'w', encoding='utf-8').write(s)

# 3) docs/privacy-policy.md mirror
p = os.path.join(root, 'docs/privacy-policy.md')
s = io.open(p, encoding='utf-8').read()
o4 = """- **مفيش حد تاني.** مفيش بيع ولا مشاركة بيانات مع شركات إعلانات، ومفيش إعلانات في التطبيق."""
n4 = """- **الشريك اللي بنى التطبيق** معاه مفاتيح السيرفر وقاعدة البيانات، فبيقدر تقنيًا يشوف ويعدّل بيانات التطبيق (الكباتن وصورهم، المشاوير، طلبات الأبونية) عشان يصلّح ويشغّل. ما بيستخدمهاش في حاجة تانية وما بيشاركهاش مع حد.
- **غير كده مفيش حد تاني.** مفيش بيع ولا مشاركة بيانات مع شركات إعلانات، ومفيش إعلانات في التطبيق."""
o5 = """الوصول ليها مقصور على صاحب المشروع."""
n5 = """الوصول ليها مقصور على صاحب المشروع، والشريك اللي بنى التطبيق للتشغيل والصيانة."""
if 'الشريك اللي بنى التطبيق** معاه' in s:
    print('docs: already there')
else:
    assert s.count(o4) == 1 and s.count(o5) == 1, 'docs anchors'
    s = s.replace(o4, n4).replace(o5, n5)
    s = s.rstrip() + "\n\n---\n\nالتطبيق اتبنى واتطلق بمشاركة %s.\n" % name
    io.open(p, 'w', encoding='utf-8').write(s)
    print('docs: patched')
