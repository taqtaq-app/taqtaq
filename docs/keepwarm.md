# إبقاء السيرفر صاحي (keep-warm) — جاهز، مش مفعّل

الخدمة المجانية على Render بتنام لما مفيش زيارات، وأول واحد يفتح التطبيق بعد النوم بيستنى.

الخطة: نداء على `/api/health` كل 10 دقايق من GitHub Actions (مجاني على المستودع العام).

## الملف اللي يتضاف (ما ينفعش يترفع بالتوكن الحالي)

`.github/workflows/keepwarm.yml`

```yaml
name: keep-warm
on:
  schedule:
    - cron: '*/10 * * * *'
  workflow_dispatch: {}
jobs:
  ping:
    runs-on: ubuntu-latest
    steps:
      - run: curl -fsS -m 20 https://taqtaq.onrender.com/api/health
```

## طريقة التفعيل

- التوكن الحالي مش معاه صلاحية `workflow`، فمش قادر يرفع الملف. الطرق:
  1. إضافته من واجهة GitHub: Add file → Create new file → `.github/workflows/keepwarm.yml` والصق اللي فوق.
  2. أو توكن جديد بصلاحية `workflow`.
- بعد ما يتضاف على `main` بيبدأ يشتغل لوحده. أول تشغيل ممكن يتأخر كام دقيقة.
- ملاحظة: GitHub بيوقف الجدولة لو المستودع مافيهوش نشاط 60 يوم.
