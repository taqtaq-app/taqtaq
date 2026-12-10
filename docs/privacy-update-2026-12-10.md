# Privacy policy and data safety: update needed for the two document types

Status: staged, NOT published. The live page at https://taqtaq.onrender.com/privacy still
describes the old captain signup. This file holds the exact replacement text so the owner
can approve the wording before anything goes public.

Why it matters: Play checks that the Data safety form, the privacy policy and the app agree.
The app now collects the document type (licence or invoice), the motor number and the chassis
number, and the second photo can be an invoice instead of a licence plate. The policy still
says the captain gives a plate number and a plate photo, which is now wrong for the invoice
path.

## 1. `public/privacy.html` and `docs/privacy-policy.md`, §2 (what we collect)

Current (both files):

    من الكابتن: الاسم، رقم الموبايل، رقم لوحة التكتك، صورة البطاقة، وصورة لوحة التكتك.

Proposed:

    من الكابتن: الاسم، رقم الموبايل، ونوع ورق التكتك (رخصة أو فاتورة/ورق حر).
    مع الرخصة: رقم اللوحة وصورة الرخصة.
    مع الفاتورة: رقم الموتور ورقم الشاسيه وصورة الفاتورة.
    وفي الحالتين: صورة البطاقة.

## 2. Same files, §4 (who sees what)

Current:

    صاحب المشروع: بيشوف بيانات الكابتن كاملة، بما فيها صور البطاقة ولوحة التكتك، عشان يراجع الطلب.

Proposed:

    صاحب المشروع: بيشوف بيانات الكابتن كاملة، بما فيها صور البطاقة وصورة الرخصة أو الفاتورة،
    عشان يراجع الطلب.

## 3. Same files, §4 rider line

Current:

    الراكب: بيشوف اسم الكابتن ورقم لوحة التكتك، وبعد ما الكابتن يقبل المشوار بيشوف رقم موبايله.

Proposed:

    الراكب: بيشوف اسم الكابتن، ورقم لوحة التكتك لو التكتك مرخّص، وبعد ما الكابتن يقبل المشوار
    بيشوف رقم موبايله عشان يتصل بيه.

(The app already hides the plate chip when a captain has no plate, so this wording matches
what a rider actually sees today.)

## 4. In-app consent text

Already updated in `app.html` (`CONSENT_TEXT`): it names «صورة رخصة التكتك» or
«صورة فاتورة التكتك (ورق حر)» according to the chosen type, and it says the rider sees the
name and the plate only for the licence path. No change needed.

## 5. `docs/play-data-safety.md` (the form to type into Play Console)

Item 3 currently reads:

    Photos: the captain's ID card photo and the tuktuk plate photo

Proposed:

    Photos: the captain's ID card photo, plus the licence photo or the invoice photo
    (the captain picks which document he has)

Add one line to the same section:

    Personal info -> Other info: the tuktuk motor number and chassis number, collected from
    captains who sign up with an invoice. Collected: YES - Shared: NO - Required for that
    path - Purpose: Account management (proving the tuk-tuk is his).

Everything else in the data safety form stays as it is: no new data types, no sharing, no
analytics, no ads.

## 6. What is NOT changing

- No new categories of data beyond the fields above.
- Retention, deletion route, contact email, and the 18+ audience statement stay as they are.
- Nothing is published until the owner approves the wording.
