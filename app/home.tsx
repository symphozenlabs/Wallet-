import { useCallback, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import { useAuth } from '../lib/auth';
import { supabase } from '../lib/supabase';
import { Dashboard, databaseOutdated, rpc, SetupRequired } from '../lib/wallet';
import { Button, Field, Notice } from '../components/ui';
import { CURRENCIES, formatMoney } from '../lib/money';
import { Card, Choice, Workspace, w } from '../components/workspace';

type Profile = { upi_id: string | null; notify_email: boolean };

export default function Home() {
  const { session, loading } = useAuth(); const router = useRouter();
  const [data, setData] = useState<Dashboard | null>(null), [fetching, setFetching] = useState(true);
  const [setup, setSetup] = useState(false), [needsUpdate, setNeedsUpdate] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [name, setName] = useState(''), [currency, setCurrency] = useState('INR'), [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null), [editing, setEditing] = useState(false);
  const [displayName, setDisplayName] = useState(''), [upi, setUpi] = useState(''), [notify, setNotify] = useState(true);

  const load = useCallback(async () => {
    if (!session) { setFetching(false); return; }
    setFetching(true); setError(''); setSetup(false); setNeedsUpdate(false);
    try {
      const [old, next] = await Promise.all([databaseOutdated(), rpc<Dashboard>('wallet_dashboard')]);
      setData(next); setNeedsUpdate(old);
      if (!old) setProfile(await rpc<Profile>('wallet_profile'));
    } catch (err) { if (err instanceof SetupRequired) setSetup(true); else setError(err instanceof Error ? err.message : 'Could not load groups.'); }
    finally { setFetching(false); }
  }, [session?.user.id]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));

  async function run(action: () => Promise<void>) {
    if (busy) return; setBusy(true); setError(''); setMessage('');
    try { await action(); } catch (err) { setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.'); } finally { setBusy(false); }
  }
  const createGroup = () => run(async () => {
    if (!name.trim() || name.trim().length > 80) throw new Error('Enter a group name of 1–80 characters.');
    const id = needsUpdate ? await rpc<string>('wallet_create_group', { group_name: name.trim() })
      : await rpc<string>('wallet_create_group', { group_name: name.trim(), currency_code: currency });
    setName(''); router.push({ pathname: '/group/[id]', params: { id } });
  });
  const accept = (id: string) => run(async () => { const gid = await rpc<string>('wallet_accept_invite', { invitation_id: id }); router.push({ pathname: '/group/[id]', params: { id: gid } }); });
  const logout = () => run(async () => { const { error } = await supabase.auth.signOut(); if (error) throw error; });
  function editProfile() { setDisplayName(session?.user.user_metadata.display_name || ''); setUpi(profile?.upi_id || ''); setNotify(profile?.notify_email ?? true); setEditing(true); setMessage(''); }
  const saveProfile = () => run(async () => {
    if (!displayName.trim() || displayName.trim().length > 80) throw new Error('Enter your name (up to 80 characters).');
    await rpc('wallet_update_profile', { upi: upi.trim() || null, notify });
    if (displayName.trim() !== session?.user.user_metadata.display_name) {
      const { error } = await supabase.auth.updateUser({ data: { display_name: displayName.trim() } }); if (error) throw error;
    }
    setProfile({ upi_id: upi.trim() || null, notify_email: notify }); setEditing(false); setMessage('Profile saved.');
  });

  if (loading) return <Workspace title="Your groups" subtitle="Loading your account…"><ActivityIndicator /></Workspace>;
  if (!session) return <Redirect href="/" />;
  return <Workspace title={`Welcome, ${session.user.user_metadata.display_name || 'friend'}.`} subtitle="A place for your people, expenses, and everything you share.">
    {!!error && <Notice error text={error} />}{!!message && <Notice text={message} />}
    {fetching ? <ActivityIndicator accessibilityLabel="Loading groups" /> : setup ? <Card><Text style={w.heading}>Groups aren’t available yet.</Text><Text style={w.muted}>Your account is ready. Wallet is finishing an update; please try again in a few minutes.</Text><Button secondary title="Check again" onPress={load} /></Card> : !!data && <>
      {!!data.invitations.length && <Card><Text style={w.heading}>You’re invited</Text>{data.invitations.map(i => <View key={i.id} style={{ gap: 12 }}><Text style={w.muted}>{i.group_name}</Text><Button title={`Join ${i.group_name}`} onPress={() => accept(i.id)} busy={busy} /></View>)}</Card>}
      {!!needsUpdate && <Notice error text="Wallet is being updated. Some actions will be unavailable until the update finishes." />}
      <Card><Text style={w.heading}>Your groups</Text>
        {!data.groups.length ? <Text style={w.muted}>No groups yet. Start with your home, a trip, or your dinner crew.</Text> : data.groups.map(g => <View key={g.id} style={{ gap: 10 }}>
          <View style={w.row}><Text style={w.heading}>{g.name}</Text><Text style={w.muted}>{g.member_count} {g.member_count === 1 ? 'member' : 'members'} · {g.currency}</Text></View>
          {typeof g.my_balance === 'number' && g.my_balance !== 0 && <Text style={w.muted}>{g.my_balance > 0 ? 'You are owed ' : 'You owe '}{formatMoney(Math.abs(g.my_balance), g.currency)}</Text>}
          {!!g.awaiting_me && <Notice text={`${g.awaiting_me} ${g.awaiting_me === 1 ? 'repayment needs' : 'repayments need'} your confirmation`} />}
          <Button secondary title={`Open ${g.name}`} onPress={() => router.push({ pathname: '/group/[id]', params: { id: g.id } })} />
        </View>)}
      </Card>
      <Card><Text style={w.heading}>Start a new group</Text>
        <Field label="Group name" value={name} onChangeText={setName} onSubmit={createGroup} />
        {!needsUpdate && <><Text style={w.muted}>Currency</Text><View style={w.chips}>{CURRENCIES.map(c => <Choice key={c.code} label={c.code} selected={currency === c.code} onPress={() => setCurrency(c.code)} />)}</View></>}
        <Text style={w.muted}>Every accepted member can add expenses. All amounts in the group use one currency, which can be changed until the first expense.</Text>
        <Button title="Create group" onPress={createGroup} busy={busy} />
      </Card>
      {!!profile && <Card><Text style={w.heading}>Your profile</Text>
        {editing ? <>
          <Field label="Your name" value={displayName} onChangeText={setDisplayName} />
          <Field label="UPI ID (optional, for example name@okaxis)" value={upi} onChangeText={setUpi} />
          <Text style={w.muted}>Members of your groups can see your UPI ID, so they can pay you back from their UPI app.</Text>
          <Text style={w.muted}>Email me when someone says they paid me</Text>
          <View style={w.chips}><Choice label="Yes" selected={notify} onPress={() => setNotify(true)} /><Choice label="No" selected={!notify} onPress={() => setNotify(false)} /></View>
          <Button title="Save profile" onPress={saveProfile} busy={busy} /><Button secondary title="Cancel" onPress={() => setEditing(false)} busy={busy} />
        </> : <>
          <Text style={w.muted}>{session.user.user_metadata.display_name || 'No name yet'} · {session.user.email}</Text>
          <Text style={w.muted}>UPI ID: {profile.upi_id || 'not added'}</Text>
          <Text style={w.muted}>Repayment emails: {profile.notify_email ? 'on' : 'off'}</Text>
          <Button secondary title="Edit profile" onPress={editProfile} />
        </>}
      </Card>}
    </>}
    <Button title="Refresh groups" secondary onPress={load} busy={fetching} /><Button title="Sign out" secondary onPress={logout} busy={busy} />
  </Workspace>;
}
