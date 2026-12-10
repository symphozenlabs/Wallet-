export type Share = { user_id: string; amount: number; expense_id?: string };
export type Expense = { id: string; description: string; amount: number; paid_by: string; spent_on: string; created_by: string; created_at: string; share_mode?: 'everyone' | 'selected'; version?: number; updated_at?: string | null };
export type SettlementStatus = 'pending' | 'confirmed' | 'declined' | 'cancelled';
// Records saved before repayment confirmation existed have no status and count as confirmed.
export type Settlement = { id: string; sender: string; recipient: string; amount: number; created_at: string; status?: SettlementStatus; created_by?: string; responded_at?: string | null };
export const counts = (s: Settlement) => !s.status || s.status === 'confirmed';
export function parseMoney(value: string): number {
  const cleaned=value.trim();
  if(!/^\d+(\.\d{1,2})?$/.test(cleaned))throw new Error('Enter an amount with no more than two decimal places.');
  const [whole,fraction='']=cleaned.split('.'); const paise=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(!Number.isSafeInteger(paise)||paise<=0||paise>1_000_000_000_000)throw new Error('Enter a positive amount up to ₹10,000,000,000.');
  return paise;
}
export function equalSplit(total: number, people: string[]): Share[] {
  if(!Number.isSafeInteger(total)||total<=0||!people.length||new Set(people).size!==people.length)throw new Error('Choose unique participants and a positive expense total.');
  const base=Math.floor(total/people.length),remainder=total%people.length;
  return people.map((user_id,i)=>({user_id,amount:base+(i<remainder?1:0)}));
}
export function balances(people: string[], expenses: Expense[], shares: Share[], settlements: Settlement[]) {
  const result: Record<string,number>=Object.fromEntries(people.map(id=>[id,0]));
  const add=(id:string,amount:number)=>{result[id]=(result[id]??0)+amount;if(!Number.isSafeInteger(result[id]))throw new Error('This balance exceeds the supported amount.');};
  expenses.forEach(e=>add(e.paid_by,e.amount));shares.forEach(s=>add(s.user_id,-s.amount));
  settlements.filter(counts).forEach(s=>{add(s.sender,s.amount);add(s.recipient,-s.amount);});return result;
}
export const formatMoney=(paise:number)=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(paise/100);
export function requestId(){
  // These identifiers prevent duplicate saves; they are not access tokens.
  if(globalThis.crypto?.randomUUID)return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c=>{const r=Math.floor(Math.random()*16);return(c==='x'?r:(r&3)|8).toString(16);});
}
export function today(){const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
export function validDate(value:string){return /^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;}
export type Transfer = { from: string; to: string; amount: number };
/** A short list of repayments that settles every balance: largest debts are matched with largest credits first. */
export function suggestTransfers(net: Record<string, number>): Transfer[] {
  const side = (sign: 1 | -1) => Object.entries(net).filter(([, v]) => v * sign > 0).map(([id, v]) => ({ id, left: Math.abs(v) }))
    .sort((a, b) => b.left - a.left || a.id.localeCompare(b.id));
  const owed = side(1), owing = side(-1), result: Transfer[] = [];
  let i = 0, j = 0;
  while (i < owing.length && j < owed.length) {
    const amount = Math.min(owing[i].left, owed[j].left);
    result.push({ from: owing[i].id, to: owed[j].id, amount });
    owing[i].left -= amount; owed[j].left -= amount;
    if (!owing[i].left) i++;
    if (!owed[j].left) j++;
  }
  return result;
}
/** Converts rupee entries per person into an exact split; empty entries count as zero. */
export function exactSplit(total: number, entries: Record<string, string>): Share[] {
  const shares = Object.entries(entries).map(([user_id, value]) => ({ user_id, amount: value.trim() ? parseShare(value) : 0 })).filter(s => s.amount > 0);
  const sum = shares.reduce((a, s) => a + s.amount, 0);
  if (!shares.length) throw new Error('Enter at least one person’s share.');
  if (sum !== total) throw new Error(`The shares add up to ${formatMoney(sum)}, but the expense is ${formatMoney(total)}. Make them match.`);
  return shares;
}
function parseShare(value: string) {
  const cleaned = value.trim();
  if (cleaned === '0' || /^0(\.0{1,2})?$/.test(cleaned)) return 0;
  return parseMoney(cleaned);
}
