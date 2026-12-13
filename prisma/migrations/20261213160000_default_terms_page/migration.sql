-- Starter Terms & Conditions page so /terms (linked in the footer) is not a
-- "not found" page. Admins edit it in Admin -> CMS & Content. An existing page
-- is never overwritten (ON CONFLICT DO NOTHING).

INSERT INTO "content_pages" ("id", "slug", "title", "body", "metaDescription", "isPublished", "createdAt", "updatedAt")
VALUES (
  gen_random_uuid()::text,
  'terms',
  'Terms & Conditions',
  $body$By creating an account or buying on AloSkill, you agree to these terms.

## Your account
- Give correct information when you sign up and keep it up to date.
- Keep your password private. You are responsible for activity on your account.
- One account is for one person. Do not share your login or resell access.

## Courses, books and products
- Course and e-book access is for your personal use. Do not copy, record, share or resell the content.
- Physical books and products are delivered to the address you give at checkout.
- Prices are shown in BDT and can change. You pay the price shown when you place the order.

## Instructors and writers
- Creators must own the rights to what they upload.
- AloSkill may review, hide or remove content that breaks these terms or the law.

## Payments and refunds
Payments are handled by our payment partners. Refunds follow our Refund Policy.

## Acceptable use
Do not misuse the site, try to break its security, or harm other users.

## Changes to these terms
We may update these terms. The date at the top of this page shows the latest version.

## Contact us
Email: support@aloskill.com
Phone: +8801896121939
Address: 20, Tipu Sultan Road, Wari, Dhaka-1203$body$,
  'The terms for using AloSkill: accounts, purchases, creator content and acceptable use.',
  true,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("slug") DO NOTHING;
