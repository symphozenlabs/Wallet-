import { Contact, LegalPage, P, Section } from '../components/LegalPage';

export default function Terms() {
  return <LegalPage title="Terms of Use">
    <P>These terms apply when you use Wallet. By creating an account, you agree to them.</P>
    <Section heading="What Wallet is">
      <P>Wallet is a record-keeping tool for shared expenses. It does not hold, send, or receive money, and it is not a bank or a payment service. Balances are calculated from what group members enter, so check them with the people involved before paying anyone.</P>
    </Section>
    <Section heading="Your account">
      <P>Use your real name and an email address you control, and keep your password private. You are responsible for what is done with your account.</P>
    </Section>
    <Section heading="Using Wallet fairly">
      <P>Do not use Wallet to send unwanted invitations, to mislead or impersonate anyone, to record anything unlawful, or to try to access groups or data that are not yours. We may limit, suspend, or close accounts that do.</P>
    </Section>
    <Section heading="Groups">
      <P>Everything entered in a group is visible to its members. Group admins can invite and remove members. Members can leave a group once their balance is settled, and the group’s history stays for the remaining members.</P>
    </Section>
    <Section heading="Availability and changes">
      <P>We work to keep Wallet available and accurate, but it is provided as it is, without guarantees that it will always be available or free of errors. We may change or stop parts of Wallet, and we will update these terms and the date above when we do.</P>
    </Section>
    <Section heading="Responsibility">
      <P>To the extent the law allows, we are not responsible for losses caused by amounts entered incorrectly, by agreements between group members, or by payments made based on Wallet’s balances.</P>
    </Section>
    <Section heading="Contact">
      <Contact />
    </Section>
  </LegalPage>;
}
