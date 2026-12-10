import { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Link } from 'expo-router';
import { colors } from './ui';

export const LAST_UPDATED = '10 December 2026';
export const CONTACT_EMAIL = process.env.EXPO_PUBLIC_CONTACT_EMAIL || '';

export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return <ScrollView style={{ backgroundColor: colors.paper }} contentContainerStyle={{ flexGrow: 1 }}>
    <View style={s.header}><Link href="/" style={s.logo}>◈ wallet</Link></View>
    <View style={s.page}>
      <Text accessibilityRole="header" style={s.title}>{title}</Text>
      <Text style={s.muted}>Last updated {LAST_UPDATED}</Text>
      {children}
      <View style={s.links}><Link href="/privacy" style={s.link}>Privacy Policy</Link><Link href="/terms" style={s.link}>Terms of Use</Link><Link href="/" style={s.link}>Back to Wallet</Link></View>
    </View>
  </ScrollView>;
}
export function Section({ heading, children }: { heading: string; children: ReactNode }) {
  return <View style={{ gap: 10 }}><Text accessibilityRole="header" style={s.heading}>{heading}</Text>{children}</View>;
}
export function P({ children }: { children: ReactNode }) { return <Text style={s.body}>{children}</Text>; }
export function Contact() {
  return CONTACT_EMAIL ? <Text style={s.body}>Write to us at <Text style={{ fontWeight: '700' }}>{CONTACT_EMAIL}</Text>.</Text>
    : <Text style={s.body}>Contact details will be published here before public launch.</Text>;
}

const s = StyleSheet.create({
  header: { padding: 24, borderBottomWidth: 1, borderColor: colors.line },
  logo: { fontSize: 29, fontWeight: '700', color: colors.green, letterSpacing: -1 },
  page: { width: '100%', maxWidth: 760, alignSelf: 'center', padding: 24, paddingBottom: 64, gap: 24 },
  title: { fontSize: 34, fontWeight: '700', color: colors.ink, letterSpacing: -1 },
  heading: { fontSize: 20, fontWeight: '700', color: colors.ink },
  body: { fontSize: 16, lineHeight: 25, color: colors.ink },
  muted: { fontSize: 14, color: colors.muted },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: 20, borderTopWidth: 1, borderColor: colors.line, paddingTop: 20 },
  link: { color: colors.green, fontWeight: '600', fontSize: 14 },
});
