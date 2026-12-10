import {useCallback,useState} from 'react';
import {ActivityIndicator,Text,View} from 'react-native';
import {Redirect,useFocusEffect,useLocalSearchParams} from 'expo-router';
import {useAuth} from '../../lib/auth';
import {Activity,databaseOutdated,GroupData,rpc} from '../../lib/wallet';
import {balances,counts,Expense,formatMoney,parseMoney,requestId,Settlement,today,validDate} from '../../lib/money';
import {Button,Field,Notice} from '../../components/ui';
import {Card,Choice,Workspace,w} from '../../components/workspace';

type Panel={kind:'expense';editing?:Expense}|{kind:'invite'}|{kind:'settle'}|null;

export default function GroupScreen(){
  const {id}=useLocalSearchParams<{id:string}>();const {session,loading}=useAuth();
  const [data,setData]=useState<GroupData|null>(null),[fetching,setFetching]=useState(true),[busy,setBusy]=useState(false);
  const [error,setError]=useState(''),[message,setMessage]=useState(''),[outdated,setOutdated]=useState(false);
  const [panel,setPanel]=useState<Panel>(null),[confirmDelete,setConfirmDelete]=useState<string|null>(null);
  const [title,setTitle]=useState(''),[amount,setAmount]=useState(''),[date,setDate]=useState(today()),[payer,setPayer]=useState('');
  const [email,setEmail]=useState(''),[other,setOther]=useState(''),[receiving,setReceiving]=useState(false),[saveId,setSaveId]=useState(requestId());

  const load=useCallback(async()=>{
    if(!session)return;setFetching(true);
    try{const [old,next]=await Promise.all([databaseOutdated(),rpc<GroupData>('wallet_group',{gid:id})]);setOutdated(old);setData(next);}
    catch(err){setData(null);setError(err instanceof Error?err.message:'Could not load this group.');}
    finally{setFetching(false);}
  },[id,session?.user.id]);
  useFocusEffect(useCallback(()=>{void load();},[load]));

  // Runs a change, shows the result, and reloads the group.
  async function run(action:()=>Promise<string|void>){
    if(busy)return;setError('');setMessage('');setBusy(true);
    try{const done=await action();if(done)setMessage(done);setPanel(null);setConfirmDelete(null);await load();}
    catch(err){setError(err instanceof Error?err.message:'Could not save. Please try again.');}
    finally{setBusy(false);}
  }

  if(loading)return <Workspace title="Your group" subtitle="Loading…" back><ActivityIndicator/></Workspace>;
  if(!session)return <Redirect href="/"/>;
  if(!data)return <Workspace title="Your group" subtitle="Shared expenses stay private to group members." back>{fetching?<ActivityIndicator/>:<><Notice error text={error||'This group is unavailable.'}/><Button title="Try again" onPress={load}/></>}</Workspace>;

  const me=session.user.id;
  const name=(user:string)=>{const m=data.members.find(x=>x.user_id===user);return m?(user===me?`${m.name} (you)`:m.name):'A former member';};
  const admin=data.members.find(m=>m.user_id===me)?.role==='admin';
  const canManage=(e:Expense)=>e.created_by===me||admin;
  const net=balances(data.members.map(m=>m.user_id),data.expenses,data.shares,data.settlements);const mine=net[me]||0;
  const pending=data.settlements.filter(s=>s.status==='pending');
  const toConfirm=pending.filter(s=>s.recipient===me);
  const sharesOf=(e:Expense)=>data.shares.filter(s=>s.expense_id===e.id);

  function open(next:Panel){
    if(busy)return;setPanel(next);setConfirmDelete(null);setError('');setMessage('');setSaveId(requestId());setEmail('');setReceiving(false);
    const e=next?.kind==='expense'?next.editing:undefined;
    setTitle(e?.description||'');setAmount(e?String(e.amount/100):'');setDate(e?.spent_on||today());setPayer(e?.paid_by||me);
    setOther(data!.members.find(m=>m.user_id!==me)?.user_id||'');
  }

  const saveExpense=()=>run(async()=>{
    if(panel?.kind!=='expense')return;
    if(!title.trim()||title.trim().length>160)throw new Error('Enter a description of 1–160 characters.');
    if(!validDate(date))throw new Error('Enter a valid date as YYYY-MM-DD.');
    const total=parseMoney(amount);
    if(panel.editing){
      await rpc('wallet_update_expense',{gid:id,eid:panel.editing.id,expected_version:panel.editing.version??1,title:title.trim(),total,payer,expense_date:date});
      return 'Expense updated.';
    }
    await rpc('wallet_add_shared_expense',{gid:id,expense_id:saveId,title:title.trim(),total,payer,expense_date:date,splits:[],mode:'everyone'});
    return `Expense saved and split between the ${data.members.length} current ${data.members.length===1?'member':'members'}.`;
  });

  const sendInvite=()=>run(async()=>{
    if(__DEV__){await rpc('wallet_invite',{gid:id,invite_email:email.trim()});return 'Invitation saved in the local preview. Email invitations work from the Vercel version after email setup.';}
    const response=await fetch('/api/invitations',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({gid:id,invite_email:email.trim()})});
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(result.error||'Could not send the invitation email.');
    return result.message||`Invitation email sent to ${email.trim()}.`;
  });

  const recordRepayment=()=>run(async()=>{
    if(!other)throw new Error('Choose another group member.');
    await rpc('wallet_settle',{gid:id,settlement_id:saveId,from_user:receiving?other:me,to_user:receiving?me:other,total:parseMoney(amount)});
    return receiving?'Repayment recorded. No money was transferred by Wallet.':`Repayment recorded. It will count once ${name(other)} confirms they received it.`;
  });

  const respond=(s:Settlement,response:'confirm'|'decline'|'cancel')=>run(async()=>{
    await rpc('wallet_respond_settlement',{gid:id,sid:s.id,response});
    return response==='confirm'?'Repayment confirmed.':response==='decline'?'Repayment declined. Balances are unchanged.':'Repayment cancelled.';
  });

  const removeExpense=(e:Expense)=>run(async()=>{await rpc('wallet_delete_expense',{gid:id,eid:e.id,expected_version:e.version??1});return `Deleted “${e.description}”. It stays in the group history.`;});
  const includeEveryone=(e:Expense)=>run(async()=>{await rpc('wallet_share_with_everyone',{gid:id,expense_id:e.id});return `“${e.description}” is now split between all ${data.members.length} members.`;});

  const statusLabel=(s:Settlement)=>s.status==='pending'?'waiting for confirmation':s.status==='declined'?'declined':s.status==='cancelled'?'cancelled':'confirmed';

  return <Workspace title={data.group.name} subtitle={`${data.members.length} ${data.members.length===1?'member':'members'} · Indian rupees · Shared expenses`} back>
    {!!error&&<Notice error text={error}/>}{!!message&&<Notice text={message}/>}
    {outdated&&<Notice error text="Wallet is being updated. Editing, deleting, and confirming repayments will work once the update finishes."/>}

    {!!toConfirm.length&&<Card><Text style={w.heading}>Did you receive these?</Text>
      {toConfirm.map(s=><View key={s.id} style={{gap:10}}>
        <Text style={w.muted}>{name(s.sender)} says they paid you {formatMoney(s.amount)} on {new Date(s.created_at).toLocaleDateString()}.</Text>
        <View style={w.chips}><Choice label="Yes, I received it" selected={false} onPress={()=>respond(s,'confirm')}/><Choice label="No, decline" selected={false} onPress={()=>respond(s,'decline')}/></View>
      </View>)}
    </Card>}

    <Card>
      <Text style={w.muted}>{mine>0?'You are owed':mine<0?'You owe':'You’re all settled up'}</Text><Text style={w.amount}>{formatMoney(Math.abs(mine))}</Text>
      <View style={w.chips}>
        <Choice label="Add expense" selected={panel?.kind==='expense'&&!panel.editing} onPress={()=>open({kind:'expense'})}/>
        {admin&&<Choice label="Invite member" selected={panel?.kind==='invite'} onPress={()=>open({kind:'invite'})}/>}
        {data.members.length>1&&<Choice label="Record repayment" selected={panel?.kind==='settle'} onPress={()=>open({kind:'settle'})}/>}
      </View>
    </Card>

    {panel&&<Card>
      <Text style={w.heading}>{panel.kind==='expense'?(panel.editing?`Edit “${panel.editing.description}”`:'Add a shared expense'):panel.kind==='invite'?'Invite someone':'Record a repayment'}</Text>
      {panel.kind==='invite'&&<><Field label="Their email address" value={email} onChangeText={setEmail} email/><Text style={w.muted}>We’ll email them an invitation. They must sign up or sign in with this same address and verify it to join. The invitation expires after 14 days. They will share expenses added after they join.</Text></>}
      {panel.kind==='expense'&&<>
        <Field label="Description" value={title} onChangeText={setTitle}/><Field label="Amount in rupees" value={amount} onChangeText={setAmount}/><Field label="Date (YYYY-MM-DD)" value={date} onChangeText={setDate}/>
        <Text style={w.muted}>Who paid?</Text>
        <View style={w.chips}>{data.members.map(m=><Choice key={m.user_id} label={name(m.user_id)} selected={payer===m.user_id} onPress={()=>setPayer(m.user_id)}/>)}</View>
        <Notice text={panel.editing?'The expense keeps the same people. If you change the amount, it is split equally between them again.':`Split equally between the ${data.members.length} current ${data.members.length===1?'member':'members'}. People who join later won’t share it unless you include them.`}/>
      </>}
      {panel.kind==='settle'&&<>
        <Notice text="Only record a repayment that has already happened outside Wallet. This does not send money."/>
        <View style={w.chips}><Choice label="I paid someone" selected={!receiving} onPress={()=>setReceiving(false)}/><Choice label="Someone paid me" selected={receiving} onPress={()=>setReceiving(true)}/></View>
        <Text style={w.muted}>{receiving?'Who paid you?':'Who did you pay?'}</Text>
        <View style={w.chips}>{data.members.filter(m=>m.user_id!==me).map(m=><Choice key={m.user_id} label={name(m.user_id)} selected={other===m.user_id} onPress={()=>setOther(m.user_id)}/>)}</View>
        <Field label="Repayment amount in rupees" value={amount} onChangeText={setAmount}/>
        {!receiving&&<Text style={w.muted}>The person you paid will be asked to confirm it before balances change.</Text>}
      </>}
      <Button title={panel.kind==='invite'?'Send invitation':panel.kind==='expense'?(panel.editing?'Save changes':'Save expense'):'Record repayment'} onPress={panel.kind==='invite'?sendInvite:panel.kind==='expense'?saveExpense:recordRepayment} busy={busy}/>
      <Button secondary title="Cancel" onPress={()=>setPanel(null)} busy={busy}/>
    </Card>}

    <Card><Text style={w.heading}>Everyone’s balance</Text>
      {data.members.map(m=><View key={m.user_id} style={w.row}><Text style={w.muted}>{name(m.user_id)}{m.role==='admin'?' · admin':''}</Text><Text style={w.muted}>{net[m.user_id]>0?'Owed ':net[m.user_id]<0?'Owes ':'Settled '}{formatMoney(Math.abs(net[m.user_id]))}</Text></View>)}
      {!!pending.length&&<Text style={w.muted}>{pending.length} {pending.length===1?'repayment is':'repayments are'} waiting for confirmation and not counted yet.</Text>}
    </Card>

    <Card><Text style={w.heading}>Expenses</Text>
      {!data.expenses.length?<Text style={w.muted}>Nothing here yet. Add your first shared expense.</Text>:data.expenses.map(e=>{
        const shares=sharesOf(e);const missing=data.members.length-shares.length;
        return <View key={e.id} style={{gap:8}}>
          <View style={w.row}><Text style={w.heading}>{e.description}</Text><Text style={w.muted}>{formatMoney(e.amount)}</Text></View>
          <Text style={w.muted}>{name(e.paid_by)} paid · {e.spent_on}{e.updated_at?' · edited':''}</Text>
          <Text style={w.muted}>{shares.map(s=>`${name(s.user_id)}: ${formatMoney(s.amount)}`).join(' · ')}</Text>
          <Text style={w.muted}>{missing>0?`Split between ${shares.length} of ${data.members.length} members`:'Split equally with everyone in the group'}</Text>
          {canManage(e)&&(confirmDelete===e.id?<View style={{gap:8}}><Notice error text={`Delete “${e.description}”? Balances will no longer include it. The group history keeps a record.`}/><View style={w.chips}><Choice label="Yes, delete" selected={false} onPress={()=>removeExpense(e)}/><Choice label="Keep it" selected={false} onPress={()=>setConfirmDelete(null)}/></View></View>
            :<View style={w.chips}>
              <Choice label="Edit" selected={panel?.kind==='expense'&&panel.editing?.id===e.id} onPress={()=>open({kind:'expense',editing:e})}/>
              <Choice label="Delete" selected={false} onPress={()=>{setPanel(null);setConfirmDelete(e.id);}}/>
              {missing>0&&<Choice label={`Include all ${data.members.length} members`} selected={false} onPress={()=>includeEveryone(e)}/>}
            </View>)}
          <View style={w.divider}/>
        </View>;
      })}
    </Card>

    {!!data.settlements.length&&<Card><Text style={w.heading}>Repayments</Text>
      {data.settlements.map(s=><View key={s.id} style={{gap:6}}>
        <Text style={[w.muted,!counts(s)&&{textDecorationLine:s.status==='pending'?'none':'line-through'}]}>{name(s.sender)} paid {name(s.recipient)} {formatMoney(s.amount)} · {new Date(s.created_at).toLocaleDateString()} · {statusLabel(s)}</Text>
        {s.status==='pending'&&s.created_by===me&&<View style={w.chips}><Choice label="Cancel this repayment" selected={false} onPress={()=>respond(s,'cancel')}/></View>}
      </View>)}
    </Card>}

    {!!data.activity?.length&&<Card><Text style={w.heading}>Activity</Text>
      {data.activity.slice(0,20).map(a=><View key={a.id} style={w.row}><Text style={[w.muted,{flex:1,minWidth:220}]}>{describe(a,name)}</Text><Text style={w.muted}>{new Date(a.created_at).toLocaleDateString()}</Text></View>)}
    </Card>}

    {admin&&!!data.invitations.length&&<Card><Text style={w.heading}>Pending invitations</Text>{data.invitations.map(i=><Text key={i.email} style={w.muted}>{i.email} · expires {new Date(i.expires_at).toLocaleDateString()}</Text>)}</Card>}
    <Button secondary title="Refresh group" onPress={load} busy={fetching||busy}/>
  </Workspace>;
}

function describe(a:Activity,name:(user:string)=>string){
  const d=a.details||{};const who=name(a.actor);const money=(v:unknown)=>formatMoney(Number(v)||0);
  switch(a.kind){
    case 'member_joined':return `${who} joined the group`;
    case 'expense_added':return `${who} added ${d.description} (${money(d.amount)})`;
    case 'expense_deleted':return `${who} deleted ${d.description} (${money(d.amount)})`;
    case 'expense_shared_with_everyone':return `${who} split ${d.description} between all ${d.members} members`;
    case 'expense_edited':{
      const b=d.before||{},n=d.after||{};const changes=[
        b.description!==n.description&&`renamed it from “${b.description}”`,
        b.amount!==n.amount&&`changed the amount from ${money(b.amount)} to ${money(n.amount)}`,
        b.paid_by!==n.paid_by&&`changed who paid to ${name(n.paid_by)}`,
        b.spent_on!==n.spent_on&&`changed the date to ${n.spent_on}`,
      ].filter(Boolean);
      return `${who} edited ${n.description}${changes.length?`: ${changes.join(', ')}`:''}`;
    }
    case 'repayment_recorded':return `${who} recorded that ${name(d.sender)} paid ${name(d.recipient)} ${money(d.amount)}${d.status==='pending'?', waiting for confirmation':''}`;
    case 'repayment_confirmed':return `${who} confirmed receiving ${money(d.amount)} from ${name(d.sender)}`;
    case 'repayment_declined':return `${who} declined a ${money(d.amount)} repayment from ${name(d.sender)}`;
    case 'repayment_cancelled':return `${who} cancelled a ${money(d.amount)} repayment to ${name(d.recipient)}`;
    default:return `${who} made a change`;
  }
}
