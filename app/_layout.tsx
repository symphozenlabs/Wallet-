import { useEffect } from 'react';
import { Text, View } from 'react-native';
import { ErrorBoundaryProps, Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { AuthProvider } from '../lib/auth';
import { installErrorReporting, reportError } from '../lib/report';
import { Button, colors } from '../components/ui';

installErrorReporting();

export default function Layout() {
  return <AuthProvider><StatusBar style="dark" /><Stack screenOptions={{ headerShown: false }} /></AuthProvider>;
}

// Shown instead of a blank page if a screen crashes.
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  useEffect(() => { reportError(error, 'render'); }, [error]);
  return <View style={{ flex: 1, backgroundColor: colors.paper, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 16 }}>
    <Text style={{ fontSize: 24, fontWeight: '700', color: colors.ink }}>Something went wrong.</Text>
    <Text style={{ fontSize: 15, color: colors.muted, textAlign: 'center', maxWidth: 420 }}>Your groups and expenses are safe. Try again, and if it keeps happening, refresh the page.</Text>
    <View style={{ width: '100%', maxWidth: 320 }}><Button title="Try again" onPress={() => { void retry(); }} /></View>
  </View>;
}
