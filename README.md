# Wallet

A responsive expense-sharing web app, with a shared foundation for future iOS and Android applications.

## Product decisions

- Expo, React Native Web, Expo Router, and TypeScript.
- Supabase PostgreSQL and email/password authentication with verified email.
- Every accepted group member can add expenses to their groups.
- Each expense is split between the people chosen when it is added: equally between some or all current members, or by exact amounts. One currency per group, initially INR by default. People who join later share only later expenses, unless the expense's creator or an admin chooses "Include all members" for an earlier equal split.
- Members can leave, and admins can remove members, once that person's balance is zero and no repayment involving them is pending. Their history stays, and they can be invited back. Expenses that involve a former member can be renamed or re-dated but not otherwise changed or deleted, so that person's settled balance never moves.
- Admins can make other members admins. A group always keeps at least one admin, and its last member cannot leave.
- The group page suggests the fewest repayments that would settle everyone up, and expenses can be searched by description, payer, amount, or date.
- Members edit and delete their own expenses; group admins can edit and delete any group expense. Deleted expenses are kept in the database and in the group history.
- Record full or partial repayments made outside the app. When the payer records a repayment, the recipient must confirm it before balances change; when the recipient records it, it counts at once.
- Every change appears in the group's activity history.
- The first release requires an internet connection to save changes.

## Build milestones

1. Application foundation and responsive navigation.
2. Authentication, email verification, and password recovery.
3. Database migrations and membership access controls.
4. Groups and email invitation acceptance.
5. Expenses, exact split calculations, and balances.
6. Settlements, activity history, and editing rules.
7. Responsive browser testing, authorization testing, and launch preparation.
8. Future native device testing, deep links, and store release preparation.

## Backend setup

Create a Supabase project named Wallet. Keep the database password in your password manager.
The app needs the project URL and public publishable key. Never use a secret or service-role key in the application.
Copy `.env.example` to `.env` when connecting the app. Local environment files are excluded from Git.

## Financial rules

- Store amounts as integer minor units (paise for INR).
- Shares must sum exactly to the expense total; round deterministically.
- Calculate balances from expenses and settlements.
- Save financial mutations atomically and validate them on the backend.
- Enforce group membership access on the backend.
- Preserve financial history when a member leaves.
- Invitations are accepted only by an authenticated user with the matching verified email.

## Current status

Account signup and sign-in were verified by the user. Implemented the group dashboard, group creation, invitations to verified email addresses, invitation acceptance, equal group expense splits, membership-based recalculation, member balances, and repayment records. The user confirmed the latest database update is applied and the live group balance matches the expected ₹65.

Database changes are applied by the project owner, never from inside the app. Run each file in `supabase/migrations/` that has not been applied yet, in file-name order, in the Wallet project's Supabase SQL Editor. The app checks `wallet_setup_version()` and shows an "update in progress" notice to users while the database is older than the app expects (currently version 4).

Invitations are sent by a server-side Vercel Function using Resend. The API verifies the signed-in user with Supabase and relies on the database admin check before sending. Keep `RESEND_API_KEY` in Vercel Environment Variables; never put it in browser code or Git. For actual delivery from a branded sender address, the email provider needs a verified sending domain. That domain is separate from Wallet's free `vercel.app` web address.

Migration 002 re-split every expense whenever someone joined. Migration `20261210000100_phase1_trustworthy_money.sql` stops that: joining no longer changes earlier expenses or settled balances. It does not undo re-splits that already happened before it was applied. It also adds expense editing and soft deletion with version checks, repayment confirmation, and the activity history (backfilled once from existing records). Repayments saved before it are treated as confirmed. Group changes are serialized with a group lock, and splits are computed on the backend. Verified regression: ₹470 and ₹600 shared by two people produces a ₹65 repayment.

## Vercel web hosting

`vercel.json` builds the Expo Router web app with `npm run build:web`, serves `dist`, and supports app routes. No purchased domain is needed; Vercel assigns a `vercel.app` address. Set `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `RESEND_API_KEY`, and `APP_BASE_URL` in Vercel Project Settings > Environment Variables. `INVITATION_FROM` is optional and defaults to Resend's test sender. Add the Vercel address, `/auth/callback`, and `/reset-password` to Supabase Authentication > URL Configuration after the first deployment.

The web invitation email links to Wallet. Recipients sign up or sign in with the invited email and then accept the pending invitation from their groups page. Local preview stores invites in-app; the deployed app sends email.

## Running locally

Install dependencies with `npm install`, then run `npm run web -- --port 8081`.
Open http://localhost:8081 on this computer. This preview is not a publicly hosted website.

In Supabase, open Authentication > URL Configuration:

- Site URL: `http://localhost:8081`
- Allowed redirect URL: `http://localhost:8081/auth/callback`
- Allowed redirect URL: `http://localhost:8081/reset-password`

Run `npm run typecheck` and `npm run build:web` to verify the application.
Use the browser version for this milestone. Native email callback handling and secure native session storage must be completed and tested before native release.

The Supabase default email service is for initial testing. Configure production SMTP before inviting public users. Actual email delivery, confirmation, and recovery require an end-to-end test with a real account.

## Verification completed

- TypeScript checks and web export passed.
- Signup rejects an empty email with a visible validation message.
- Sign-in and password-recovery navigation checked in the browser.
- Recovery without a valid session shows an invalid-link message.
- Signed-out visits to `/home` redirect to the account screen.
- Layout visually checked at desktop size and a 390-pixel phone width.
- Local `.env` is excluded from Git.
- User confirmed local Supabase redirect URLs are saved.

The user reached the signed-in welcome screen. Password recovery and sign-out still need a real-account test.

Group verification: monetary calculations and split conservation tests pass. A temporary PostgreSQL-compatible PGlite database verified repeatable migration, email verification, outsider denial, invitation ownership, admin permissions, expense creation by an invited member, invalid split rollback, expense/repayment retry deduplication, and anonymous denial. These checks do not replace live Supabase integration testing after the migration is applied.

All storage tables are in a private schema, have RLS enabled, and have no grants to browser roles. Public database functions enforce verified identity and membership before reading or writing. `tests/phase2.test.mjs` checks the Phase 2 rules on top of data saved under Phase 1: server-checked custom splits, leaving and removal only when settled, protection of former members' expenses, rejoining, and admin roles. `tests/phase1.test.mjs` applies every migration (the Phase 1 one twice) to a temporary PGlite database and checks the Phase 1 rules: joining leaves history unchanged, pending repayments do not count, only recipients confirm, only creators or admins edit and delete, stale edits are rejected, retries are harmless, history is recorded, and helpers and tables stay closed to app roles.
