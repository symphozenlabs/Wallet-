import {useState} from 'react';
import {Text,View} from 'react-native';
import {Expense,equalSplit,exactSplit,formatMoney,parseMoney,Share,today,validDate} from '../lib/money';
import type {Member} from '../lib/wallet';
import {Button,Field,Notice} from './ui';
import {Choice,w} from './workspace';

export type ExpenseValues={title:string;total:number;payer:string;date:string;splits:Share[]};
type Mode='equal'|'exact';

/** Add or edit an expense: who paid, and who shares it equally or by exact amounts. */
export function ExpenseForm({members,me,editing,editingShares=[],busy,name,currency='INR',onSave,onCancel}:{
  members:Member[];me:string;editing?:Expense;editingShares?:Share[];busy:boolean;name:(user:string)=>string;currency?:string;
  onSave:(values:ExpenseValues)=>void;onCancel:()=>void;
}){
  const active=members.filter(m=>!m.left_at);
  const fmt=(v:number)=>formatMoney(v,currency);
  const unevenEdit=editingShares.length>0&&Math.max(...editingShares.map(s=>s.amount))-Math.min(...editingShares.map(s=>s.amount))>1;
  const [title,setTitle]=useState(editing?.description||''),[amount,setAmount]=useState(editing?String(editing.amount/100):'');
  const [date,setDate]=useState(editing?.spent_on||today()),[payer,setPayer]=useState(editing?.paid_by||me);
  const [mode,setMode]=useState<Mode>(unevenEdit?'exact':'equal');
  const [people,setPeople]=useState<string[]>(editingShares.length?editingShares.map(s=>s.user_id):active.map(m=>m.user_id));
  const [exact,setExact]=useState<Record<string,string>>(()=>Object.fromEntries(active.map(m=>[m.user_id,(()=>{const s=editingShares.find(x=>x.user_id===m.user_id);return s?String(s.amount/100):'';})()])));
  const [error,setError]=useState('');

  // Everyone in the form keeps joining order so equal splits match the server's rounding.
  const ordered=(ids:string[])=>active.map(m=>m.user_id).filter(id=>ids.includes(id));
  const toggle=(id:string)=>setPeople(p=>p.includes(id)?p.filter(x=>x!==id):[...p,id]);
  let total:number|null=null;try{total=amount.trim()?parseMoney(amount):null;}catch{total=null;}
  const exactSum=Object.values(exact).reduce((sum,v)=>{try{return sum+(v.trim()&&!/^0(\.0{1,2})?$/.test(v.trim())?parseMoney(v):0);}catch{return sum;}},0);
  // Editing an expense that includes someone who has left: keep its split as it is.
  const lockedSplit=!!editing&&editingShares.some(s=>!active.some(m=>m.user_id===s.user_id));

  function submit(){
    setError('');
    try{
      if(!title.trim()||title.trim().length>160)throw new Error('Enter a description of 1–160 characters.');
      if(!validDate(date))throw new Error('Enter a valid date as YYYY-MM-DD.');
      const value=parseMoney(amount);
      const splits=lockedSplit?editingShares.map(({user_id,amount})=>({user_id,amount}))
        :mode==='equal'?(people.length?equalSplit(value,ordered(people)):(()=>{throw new Error('Choose at least one person to share it.');})())
        :exactSplit(value,exact,currency);
      onSave({title:title.trim(),total:value,payer,date,splits});
    }catch(err){setError(err instanceof Error?err.message:'Check the expense details.');}
  }

  return <View style={{gap:18}}>
    <Field label="Description" value={title} onChangeText={setTitle}/>
    <Field label={`Amount (${currency})`} value={amount} onChangeText={setAmount}/>
    <Field label="Date (YYYY-MM-DD)" value={date} onChangeText={setDate}/>
    {lockedSplit?<Notice text="This expense includes someone who has left the group, so only its description and date can change."/>:<>
      <Text style={w.muted}>Who paid?</Text>
      <View style={w.chips}>{active.map(m=><Choice key={m.user_id} label={name(m.user_id)} selected={payer===m.user_id} onPress={()=>setPayer(m.user_id)}/>)}</View>
      <Text style={w.muted}>How should it be split?</Text>
      <View style={w.chips}><Choice label="Equally" selected={mode==='equal'} onPress={()=>setMode('equal')}/><Choice label="Exact amounts" selected={mode==='exact'} onPress={()=>setMode('exact')}/></View>
      {mode==='equal'?<>
        <Text style={w.muted}>Between whom? {people.length?`${people.length} ${people.length===1?'person':'people'}`:'Choose at least one'}{total&&people.length?` · ${fmt(Math.floor(total/people.length))} each`:''}</Text>
        <View style={w.chips}>{active.map(m=><Choice key={m.user_id} label={name(m.user_id)} selected={people.includes(m.user_id)} onPress={()=>toggle(m.user_id)}/>)}</View>
      </>:<>
        {active.map(m=><Field key={m.user_id} label={`${name(m.user_id)} pays (${currency})`} value={exact[m.user_id]||''} onChangeText={v=>setExact(e=>({...e,[m.user_id]:v}))}/>)}
        <Text style={[w.muted,total!==null&&exactSum!==total&&{color:'#8B2929'}]}>{total===null?`Entered ${fmt(exactSum)}`:exactSum===total?`Adds up to ${fmt(total)}`:exactSum<total?`${fmt(total-exactSum)} left to assign`:`${fmt(exactSum-total)} too much`}</Text>
      </>}
      {!editing&&<Text style={w.muted}>People who join later won’t share this expense unless you include them.</Text>}
    </>}
    {!!error&&<Notice error text={error}/>}
    <Button title={editing?'Save changes':'Save expense'} onPress={submit} busy={busy}/>
    <Button secondary title="Cancel" onPress={onCancel} busy={busy}/>
  </View>;
}
