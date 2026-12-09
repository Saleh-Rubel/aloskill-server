-- Starter Privacy Policy and Refund Policy pages so /privacy and /refund-policy
-- are not empty. Admins edit them in Admin -> CMS & Content. Existing pages are
-- never overwritten (ON CONFLICT DO NOTHING).

INSERT INTO "content_pages" ("id", "slug", "title", "body", "metaDescription", "isPublished", "createdAt", "updatedAt")
VALUES (
  gen_random_uuid()::text,
  'privacy',
  'Privacy Policy',
  $body$This policy explains what information AloSkill collects when you use our website and how we use it.

## Information we collect
- Account details you give us, such as your name, email address and phone number.
- Order and payment details needed to deliver courses, books and products. Card and mobile banking details are handled by our payment partners, not stored by AloSkill.
- Learning activity, such as enrolled courses, lesson progress, quiz results and certificates.
- Technical information, such as your browser, device and IP address, used to keep the site secure and working.

## How we use your information
- To create and manage your account.
- To process orders, deliver purchases and provide support.
- To track your learning progress and issue certificates.
- To send important account and order messages.
- To protect AloSkill and our users from fraud and misuse.

## Sharing your information
We do not sell your personal information. We share it only with services that help us run AloSkill, such as payment gateways and delivery partners, and only as much as they need to do that work, or when the law requires it.

## Your choices
You can view and update your profile at any time. To ask us to delete your account or data, contact us using the details below.

## Contact us
Email: support@aloskill.com
Phone: +8801896121939
Address: 20, Tipu Sultan Road, Wari, Dhaka-1203$body$,
  'How AloSkill collects, uses and protects your personal information.',
  true,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "content_pages" ("id", "slug", "title", "body", "metaDescription", "isPublished", "createdAt", "updatedAt")
VALUES (
  gen_random_uuid()::text,
  'refund-policy',
  'Refund Policy',
  $body$We want you to be happy with what you buy on AloSkill. This page explains when and how you can ask for a refund.

## Courses and e-books
Digital purchases give instant access. If a course or e-book does not work, or is very different from its description, contact us and we will review your request.

## Physical books and products
If an item arrives damaged, faulty or not as ordered, contact us with your order number and a photo of the item. We will arrange a replacement or a refund after checking it.

## How to request a refund
- Email support@aloskill.com or call +8801896121939.
- Include your order number and the reason for the request.
- We will reply with the next steps.

## How refunds are paid
Approved refunds are returned through the original payment method where possible.

## Contact us
Email: support@aloskill.com
Phone: +8801896121939
Address: 20, Tipu Sultan Road, Wari, Dhaka-1203$body$,
  'When and how you can request a refund for AloSkill courses, books and products.',
  true,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("slug") DO NOTHING;
