import { Contact, LegalPage, P, Section } from '../components/LegalPage';

export default function Privacy() {
  return <LegalPage title="Privacy Policy">
    <P>Wallet helps groups of people keep track of shared expenses. This page explains what information Wallet keeps, why, and who can see it.</P>
    <Section heading="What we collect">
      <P>• Your account: your name, your email address, and your password. Passwords are stored by our sign-in provider in a hashed form that we cannot read.</P>
      <P>• What you and your groups enter: group names, expense descriptions, amounts, dates, who paid, how costs are split, repayment records, and a history of changes.</P>
      <P>• Invitations: the email addresses that group admins invite.</P>
      <P>• Technical information: when the app crashes, a short error report about the crash. We remove email addresses, sign-in tokens, and web address details from these reports before storing them. Our hosting provider may also record IP addresses in its logs for security and reliability.</P>
    </Section>
    <Section heading="How we use it">
      <P>We use this information only to run Wallet: to sign you in, to show balances to the people in your groups, to send account and invitation emails, to prevent abuse such as bulk invitations, and to find and fix problems. We do not sell your information or use it for advertising.</P>
    </Section>
    <Section heading="Who can see it">
      <P>Everyone in a group can see the group’s members’ names, expenses, repayments, and history. Group admins can also see the email addresses of pending invitations. People outside a group cannot see anything in it.</P>
      <P>Wallet relies on these service providers, which process information on our behalf: Supabase (database and sign-in), Vercel (hosting), and Resend (invitation email).</P>
    </Section>
    <Section heading="How long we keep it">
      <P>We keep your account and group information while your account exists. When you leave a group, the expenses and repayments you were part of stay in that group, because the other members’ balances depend on them.</P>
    </Section>
    <Section heading="Your choices">
      <P>You can ask us for a copy of your information, ask us to correct it, or ask us to delete your account. Some group records may need to be kept, without your name, so that other members’ balances remain correct.</P>
      <Contact />
    </Section>
    <Section heading="Security">
      <P>Wallet uses encrypted connections, checks group membership on the server for every read and change, and limits how many invitations can be sent. No system is perfectly secure, so please use a strong password that you do not use elsewhere.</P>
    </Section>
    <Section heading="Changes">
      <P>If we change this policy, we will update the date at the top of this page.</P>
    </Section>
  </LegalPage>;
}
