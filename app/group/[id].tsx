import {useCallback,useState} from 'react';
import {ActivityIndicator,Linking,Text,View} from 'react-native';
import {Redirect,useFocusEffect,useLocalSearchParams,useRouter} from 'expo-router';
import {useAuth} from '../../lib/auth';
import {Activity,databaseOutdated,GroupData,rpc} from '../../lib/wallet';
import {balances,counts,CURRENCIES,currencyLabel,Expense,formatMoney,parseMoney,requestId,Settlement,suggestTransfers,upiLink} from '../../lib/money';
import {attachReceipt,openReceipt,removeReceipt} from '../../lib/receipts';
import {Button,Field,Notice} from '../../components/ui';
import {Card,Choice,Workspace,w} from '../../components/workspace';
import {ExpenseForm,ExpenseValues} from '../../components/ExpenseForm';

type Panel={kind:'expense';editing?:Expense}|{kind:'invite'}|{kind:'settle'}|null;
type Confirm={kind:'delete';id:string}|{kind:'remove';id:string}|null;

export default function GroupScreen(){
  const {id}=useLocalSearchParams<{id:string}>();const {session,loading}=useAuth();const router=useRouter();
  const [data,setData]=useState<GroupData|null>(null),[fetching,setFetching]=useState(true),[busy,setBusy]=useState(false);
  const [error,setError]=useState(''),[message,setMessage]=useState(''),[outdated,setOutdated]=useState(false);
  const [panel,setPanel]=useState<Panel>(null),[confirm,setConfirm]=useState<Confirm>(null);
  const [amount,setAmount]=useState(''),[email,setEmail]=useState(''),[other,setOther]=useState(''),[receiving,setReceiving]=useState(false),[saveId,setSaveId]=useState(requestId());
  const [search,setSearch]=useState(''),[onlyMine,setOnlyMine]=useState(false);

  const load=useCallback(async()=>{
    if(!session)return;setFetching(true);
    try{const [old,next]=await Promise.all([databaseOutdated(),rpc<GroupData>('wallet_group',{gid:id})]);setOutdated(old);setData(next);}
    catch(err){setData(null);setError(err instanceof Error?err.message:'Could not load this group.');}
    finally{setFetching(false);}
  },[id,session?.user.id]);
  useFocusEffect(useCallback(()=>{void load();},[load]));

  // Runs a change, shows the result, and reloads the group.
  async function run(action:()=>Promise<string|void>,after?:()=>void){
    if(busy)return;setError('');setMessage('');setBusy(true);
    try{const done=await action();if(done)setMessage(done);setPanel(null);setConfirm(null);if(after)after();else await load();}
    catch(err){setError(err instanceof Error?err.message:'Could not save. Please try again.');}
    finally{setBusy(false);}
  }

  if(loading)return <Workspace title="Your group" subtitle="Loading…" back><ActivityIndicator/></Workspace>;
  if(!session)return <Redirect href="/"/>;
  if(!data)return <Workspace title="Your group" subtitle="Shared expenses stay private to group members." back>{fetching?<ActivityIndicator/>:<><Notice error text={error||'This group is unavailable.'}/><Button title="Try again" onPress={load}/></>}</Workspace>;

  const me=session.user.id;
  const currency=data.group.currency||'INR';const money=(v:number)=>formatMoney(v,currency);
  const active=data.members.filter(m=>!m.left_at);
  const name=(user:string)=>{const m=data.members.find(x=>x.user_id===user);if(!m)return 'A former member';return user===me?`${m.name} (you)`:m.left_at?`${m.name} (left)`:m.name;};
  const admin=active.find(m=>m.user_id===me)?.role==='admin';
  const canManage=(e:Expense)=>e.created_by===me||admin;
  const net=balances(data.members.map(m=>m.user_id),data.expenses,data.shares,data.settlements);const mine=net[me]||0;
  const pending=data.settlements.filter(s=>s.status==='pending');
  const toConfirm=pending.filter(s=>s.recipient===me);
  const sharesOf=(e:Expense)=>data.shares.filter(s=>s.expense_id===e.id);
  const transfers=suggestTransfers(net);
  const payee=(user:string)=>active.find(m=>m.user_id===user)?.upi_id||null;
  const query=search.trim().toLowerCase();
  const expenses=data.expenses.filter(e=>(!onlyMine||e.paid_by===me||sharesOf(e).some(s=>s.user_id===me))
    &&(!query||e.description.toLowerCase().includes(query)||name(e.paid_by).toLowerCase().includes(query)||money(e.amount).includes(query)||e.spent_on.includes(query)));

  function open(next:Panel,prefill?:{other:string;receiving:boolean;amount:number}){
    if(busy)return;setPanel(next);setConfirm(null);setError('');setMessage('');setSaveId(requestId());setEmail('');
    setReceiving(prefill?.receiving??false);setAmount(prefill?String(prefill.amount/100):'');
    setOther(prefill?.other||active.find(m=>m.user_id!==me)?.user_id||'');
  }

  const saveExpense=(v:ExpenseValues)=>run(async()=>{
    const editing=panel?.kind==='expense'?panel.editing:undefined;
    await rpc('wallet_save_expense',{gid:id,eid:editing?.id??saveId,expected_version:editing?(editing.version??1):null,title:v.title,total:v.total,payer:v.payer,expense_date:v.date,splits:v.splits});
    return editing?'Expense updated.':`Expense saved and split between ${v.splits.length} ${v.splits.length===1?'person':'people'}.`;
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
    if(!receiving)void notifyRecipient(saveId);
    return receiving?'Repayment recorded. No money was transferred by Wallet.':`Repayment recorded. It will count once ${name(other)} confirms they received it.`;
  });

  const respond=(s:Settlement,response:'confirm'|'decline'|'cancel')=>run(async()=>{
    await rpc('wallet_respond_settlement',{gid:id,sid:s.id,response});
    return response==='confirm'?'Repayment confirmed.':response==='decline'?'Repayment declined. Balances are unchanged.':'Repayment cancelled.';
  });

  const removeExpense=(e:Expense)=>run(async()=>{await rpc('wallet_delete_expense',{gid:id,eid:e.id,expected_version:e.version??1});return `Deleted “${e.description}”. It stays in the group history.`;});
  const includeEveryone=(e:Expense)=>run(async()=>{await rpc('wallet_share_with_everyone',{gid:id,expense_id:e.id});return `“${e.description}” is now split between all ${active.length} members.`;});
  const setRole=(user:string,role:'admin'|'member')=>run(async()=>{await rpc('wallet_set_role',{gid:id,member:user,new_role:role});return role==='admin'?`${name(user)} is now an admin.`:`${name(user)} is no longer an admin.`;});
  const removeMember=(user:string)=>user===me
    ?run(async()=>{await rpc('wallet_remove_member',{gid:id,member:me});},()=>router.replace('/home'))
    :run(async()=>{await rpc('wallet_remove_member',{gid:id,member:user});return `${name(user)} was removed. Their history stays in the group.`;});

  // Best effort: asks the server to email the recipient. A failure never blocks the repayment.
  async function notifyRecipient(sid:string){
    if(__DEV__)return;
    try{await fetch('/api/notify',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session!.access_token}`},body:JSON.stringify({gid:id,sid})});}catch{}
  }
  const receipt=(e:Expense,action:'attach'|'open'|'remove')=>run(async()=>{
    if(action==='open'){await openReceipt(e.receipt_path!);return;}
    if(action==='remove'){await removeReceipt(id,e.id,e.receipt_path!);return 'Receipt removed.';}
    return (await attachReceipt(id,e.id,e.receipt_path))?'Receipt attached.':undefined;
  });
  const changeCurrency=(code:string)=>run(async()=>{await rpc('wallet_set_group_currency',{gid:id,currency_code:code});return `The group now uses ${currencyLabel(code)}.`;});
  const statusLabel=(s:Settlement)=>s.status==='pending'?'waiting for confirmation':s.status==='declined'?'declined':s.status==='cancelled'?'cancelled':'confirmed';
  const editing=panel?.kind==='expense'?panel.editing:undefined;

  return <Workspace title={data.group.name} subtitle={`${active.length} ${active.length===1?'member':'members'} · ${currencyLabel(currency)} · Shared expenses`} back>
    {!!error&&<Notice error text={error}/>}{!!message&&<Notice text={message}/>}
    {outdated&&<Notice error text="Wallet is being updated. Some actions will work once the update finishes."/>}

    {!!toConfirm.length&&<Card><Text style={w.heading}>Did you receive these?</Text>
      {toConfirm.map(s=><View key={s.id} style={{gap:10}}>
        <Text style={w.muted}>{name(s.sender)} says they paid you {money(s.amount)} on {new Date(s.created_at).toLocaleDateString()}.</Text>
        <View style={w.chips}><Choice label="Yes, I received it" selected={false} onPress={()=>respond(s,'confirm')}/><Choice label="No, decline" selected={false} onPress={()=>respond(s,'decline')}/></View>
      </View>)}
    </Card>}

    <Card>
      <Text style={w.muted}>{mine>0?'You are owed':mine<0?'You owe':'You’re all settled up'}</Text><Text style={w.amount}>{money(Math.abs(mine))}</Text>
      <View style={w.chips}>
        <Choice label="Add expense" selected={panel?.kind==='expense'&&!panel.editing} onPress={()=>open({kind:'expense'})}/>
        {admin&&<Choice label="Invite member" selected={panel?.kind==='invite'} onPress={()=>open({kind:'invite'})}/>}
        {active.length>1&&<Choice label="Record repayment" selected={panel?.kind==='settle'} onPress={()=>open({kind:'settle'})}/>}
      </View>
    </Card>

    {panel&&<Card>
      <Text style={w.heading}>{panel.kind==='expense'?(editing?`Edit “${editing.description}”`:'Add an expense'):panel.kind==='invite'?'Invite someone':'Record a repayment'}</Text>
      {panel.kind==='expense'&&<ExpenseForm key={editing?.id||saveId} members={data.members} me={me} editing={editing} editingShares={editing?sharesOf(editing):[]} busy={busy} name={name} currency={currency} onSave={saveExpense} onCancel={()=>setPanel(null)}/>}
      {panel.kind==='invite'&&<><Field label="Their email address" value={email} onChangeText={setEmail} email/><Text style={w.muted}>We’ll email them an invitation. They must sign up or sign in with this same address and verify it to join. The invitation expires after 14 days. They will share expenses added after they join.</Text></>}
      {panel.kind==='settle'&&<>
        <Notice text="Only record a repayment that has already happened outside Wallet. This does not send money."/>
        <View style={w.chips}><Choice label="I paid someone" selected={!receiving} onPress={()=>setReceiving(false)}/><Choice label="Someone paid me" selected={receiving} onPress={()=>setReceiving(true)}/></View>
        <Text style={w.muted}>{receiving?'Who paid you?':'Who did you pay?'}</Text>
        <View style={w.chips}>{active.filter(m=>m.user_id!==me).map(m=><Choice key={m.user_id} label={name(m.user_id)} selected={other===m.user_id} onPress={()=>setOther(m.user_id)}/>)}</View>
        <Field label={`Repayment amount (${currency})`} value={amount} onChangeText={setAmount}/>
        {!receiving&&<Text style={w.muted}>The person you paid will be asked to confirm it before balances change.</Text>}
      </>}
      {panel.kind!=='expense'&&<><Button title={panel.kind==='invite'?'Send invitation':'Record repayment'} onPress={panel.kind==='invite'?sendInvite:recordRepayment} busy={busy}/><Button secondary title="Cancel" onPress={()=>setPanel(null)} busy={busy}/></>}
    </Card>}

    {!!transfers.length&&<Card><Text style={w.heading}>Settle up</Text>
      <Text style={w.muted}>The fewest repayments that would clear every balance.</Text>
      {transfers.map(t=><View key={`${t.from}-${t.to}`} style={{gap:8}}>
        <Text style={w.muted}>{name(t.from)} pays {name(t.to)} {money(t.amount)}</Text>
        {t.from===me&&<View style={w.chips}>
          {currency==='INR'&&!!payee(t.to)&&<Choice label="Pay with UPI" selected={false} onPress={()=>{void Linking.openURL(upiLink({upi:payee(t.to)!,name:name(t.to)},t.amount,`Wallet: ${data.group.name}`)).catch(()=>setError(`No UPI app opened. Pay ${payee(t.to)} from your UPI app, then record it here.`));}}/>}
          <Choice label="I paid this" selected={false} onPress={()=>open({kind:'settle'},{other:t.to,receiving:false,amount:t.amount})}/>
        </View>}
        {t.from===me&&currency==='INR'&&!!payee(t.to)&&<Text style={w.muted}>{name(t.to)}’s UPI ID: {payee(t.to)}. After paying, choose “I paid this” so they can confirm it.</Text>}
        {t.to===me&&<View style={w.chips}><Choice label="I received this" selected={false} onPress={()=>open({kind:'settle'},{other:t.from,receiving:true,amount:t.amount})}/></View>}
      </View>)}
      {!!pending.length&&<Text style={w.muted}>{pending.length} {pending.length===1?'repayment is':'repayments are'} waiting for confirmation and not counted yet.</Text>}
    </Card>}

    <Card><Text style={w.heading}>Members</Text>
      {active.map(m=>{const balance=net[m.user_id]||0;const self=m.user_id===me;
        return <View key={m.user_id} style={{gap:8}}>
          <View style={w.row}><Text style={w.muted}>{name(m.user_id)}{m.role==='admin'?' · admin':''}</Text><Text style={w.muted}>{balance>0?'Owed ':balance<0?'Owes ':'Settled '}{money(Math.abs(balance))}</Text></View>
          {confirm?.kind==='remove'&&confirm.id===m.user_id?<View style={{gap:8}}>
            <Notice error text={self?'Leave this group? You will lose access, but your expenses and repayments stay in its history. An admin can invite you back.':`Remove ${name(m.user_id)}? They will lose access, but their history stays. You can invite them back later.`}/>
            <View style={w.chips}><Choice label={self?'Yes, leave':'Yes, remove'} selected={false} onPress={()=>removeMember(m.user_id)}/><Choice label="Cancel" selected={false} onPress={()=>setConfirm(null)}/></View>
          </View>:(self||admin)&&active.length>1&&<View style={w.chips}>
            {admin&&!self&&<Choice label={m.role==='admin'?'Remove admin':'Make admin'} selected={false} onPress={()=>setRole(m.user_id,m.role==='admin'?'member':'admin')}/>}
            <Choice label={self?'Leave group':'Remove'} selected={false} onPress={()=>{setPanel(null);setConfirm({kind:'remove',id:m.user_id});}}/>
          </View>}
        </View>;})}
      <Text style={w.muted}>Someone can leave or be removed once their balance is settled.</Text>
    </Card>

    <Card><Text style={w.heading}>Expenses</Text>
      {data.expenses.length>3&&<><Field label="Search expenses" value={search} onChangeText={setSearch}/>
        <View style={w.chips}><Choice label="All expenses" selected={!onlyMine} onPress={()=>setOnlyMine(false)}/><Choice label="Ones I’m in" selected={onlyMine} onPress={()=>setOnlyMine(true)}/></View></>}
      {!data.expenses.length?<Text style={w.muted}>Nothing here yet. Add your first shared expense.</Text>
      :!expenses.length?<Text style={w.muted}>No expenses match.</Text>
      :expenses.map(e=>{
        const shares=sharesOf(e);const missing=active.filter(m=>!shares.some(s=>s.user_id===m.user_id)).length;
        const deleting=confirm?.kind==='delete'&&confirm.id===e.id;
        return <View key={e.id} style={{gap:8}}>
          <View style={w.row}><Text style={w.heading}>{e.description}</Text><Text style={w.muted}>{money(e.amount)}</Text></View>
          <Text style={w.muted}>{name(e.paid_by)} paid · {e.spent_on}{e.updated_at?' · edited':''}</Text>
          <Text style={w.muted}>{shares.map(s=>`${name(s.user_id)}: ${money(s.amount)}`).join(' · ')}</Text>
          {!!e.receipt_path&&<View style={w.chips}><Choice label={e.receipt_type==='application/pdf'?'View receipt (PDF)':'View receipt'} selected={false} onPress={()=>receipt(e,'open')}/></View>}
          {canManage(e)&&(deleting?<View style={{gap:8}}><Notice error text={`Delete “${e.description}”? Balances will no longer include it. The group history keeps a record.`}/><View style={w.chips}><Choice label="Yes, delete" selected={false} onPress={()=>removeExpense(e)}/><Choice label="Keep it" selected={false} onPress={()=>setConfirm(null)}/></View></View>
            :<View style={w.chips}>
              <Choice label="Edit" selected={editing?.id===e.id} onPress={()=>open({kind:'expense',editing:e})}/>
              <Choice label="Delete" selected={false} onPress={()=>{setPanel(null);setConfirm({kind:'delete',id:e.id});}}/>
              {!!e.receipt_path&&<Choice label="Remove receipt" selected={false} onPress={()=>receipt(e,'remove')}/>}
              <Choice label={e.receipt_path?'Replace receipt':'Attach receipt'} selected={false} onPress={()=>receipt(e,'attach')}/>
              {missing>0&&e.share_mode!=='selected'&&<Choice label={`Include all ${active.length} members`} selected={false} onPress={()=>includeEveryone(e)}/>}
            </View>)}
          <View style={w.divider}/>
        </View>;
      })}
    </Card>

    {!!data.settlements.length&&<Card><Text style={w.heading}>Repayments</Text>
      {data.settlements.map(s=><View key={s.id} style={{gap:6}}>
        <Text style={[w.muted,!counts(s)&&s.status!=='pending'&&{textDecorationLine:'line-through'}]}>{name(s.sender)} paid {name(s.recipient)} {money(s.amount)} · {new Date(s.created_at).toLocaleDateString()} · {statusLabel(s)}</Text>
        {s.status==='pending'&&s.created_by===me&&<View style={w.chips}><Choice label="Cancel this repayment" selected={false} onPress={()=>respond(s,'cancel')}/></View>}
      </View>)}
    </Card>}

    {!!data.activity?.length&&<Card><Text style={w.heading}>Activity</Text>
      {data.activity.slice(0,20).map(a=><View key={a.id} style={w.row}><Text style={[w.muted,{flex:1,minWidth:220}]}>{describe(a,name,money)}</Text><Text style={w.muted}>{new Date(a.created_at).toLocaleDateString()}</Text></View>)}
    </Card>}

    {admin&&!data.expenses.length&&!data.settlements.length&&<Card><Text style={w.heading}>Group currency</Text>
      <Text style={w.muted}>{currencyLabel(currency)}. You can change it until the first expense or repayment is recorded.</Text>
      <View style={w.chips}>{CURRENCIES.map(c=><Choice key={c.code} label={c.code} selected={currency===c.code} onPress={()=>changeCurrency(c.code)}/>)}</View>
    </Card>}

    {admin&&!!data.invitations.length&&<Card><Text style={w.heading}>Pending invitations</Text>{data.invitations.map(i=><Text key={i.email} style={w.muted}>{i.email} · expires {new Date(i.expires_at).toLocaleDateString()}</Text>)}</Card>}
    <Button secondary title="Refresh group" onPress={load} busy={fetching||busy}/>
  </Workspace>;
}

function describe(a:Activity,name:(user:string)=>string,format:(v:number)=>string){
  const d=a.details||{};const who=name(a.actor);const money=(v:unknown)=>format(Number(v)||0);
  switch(a.kind){
    case 'member_joined':return `${who} joined the group`;
    case 'member_left':return `${who} left the group`;
    case 'member_removed':return `${who} removed ${name(d.member)} from the group`;
    case 'role_changed':return d.role==='admin'?`${who} made ${name(d.member)} an admin`:`${who} removed ${name(d.member)} as admin`;
    case 'expense_added':return `${who} added ${d.description} (${money(d.amount)})${d.people?` for ${d.people} ${d.people===1?'person':'people'}`:''}`;
    case 'currency_changed':return `${who} changed the group currency from ${d.from} to ${d.to}`;
    case 'receipt_added':return `${who} attached a receipt to ${d.description}`;
    case 'receipt_replaced':return `${who} replaced the receipt for ${d.description}`;
    case 'receipt_removed':return `${who} removed the receipt from ${d.description}`;
    case 'expense_deleted':return `${who} deleted ${d.description} (${money(d.amount)})`;
    case 'expense_shared_with_everyone':return `${who} split ${d.description} between all ${d.members} members`;
    case 'expense_edited':{
      const b=d.before||{},n=d.after||{};const changes=[
        b.description!==n.description&&`renamed it from “${b.description}”`,
        b.amount!==n.amount&&`changed the amount from ${money(b.amount)} to ${money(n.amount)}`,
        b.paid_by!==n.paid_by&&`changed who paid to ${name(n.paid_by)}`,
        b.spent_on!==n.spent_on&&`changed the date to ${n.spent_on}`,
        d.split_changed&&'changed the split',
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
