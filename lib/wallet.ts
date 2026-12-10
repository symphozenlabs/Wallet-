import { supabase } from './supabase';
import type { Expense,Share,Settlement } from './money';
export type Group={id:string;name:string;currency:string;role?:string;member_count?:number;awaiting_me?:number;my_balance?:number};
export type Member={user_id:string;name:string;role:'admin'|'member';joined_at?:string;left_at?:string|null;upi_id?:string|null};
export type Activity={id:number;actor:string;kind:string;subject_id:string|null;details:Record<string,any>;created_at:string};
export type Dashboard={groups:Group[];invitations:{id:string;group_name:string;expires_at:string}[]};
export type GroupData={group:Group;members:Member[];expenses:Expense[];shares:Share[];settlements:Settlement[];activity?:Activity[];invitations:{email:string;expires_at:string}[]};
// The database version this app build expects (see supabase/migrations).
export const REQUIRED_DATABASE_VERSION=6;
export class SetupRequired extends Error{}
export async function rpc<T>(name:string,args?:Record<string,unknown>):Promise<T>{
  const {data,error}=await supabase.rpc(name,args);
  if(error){if(error.code==='PGRST202'||error.code==='42883')throw new SetupRequired('Wallet is being updated. Please try again in a few minutes.');throw new Error(error.message);}
  return data as T;
}
/** True when the database is older than this app build expects. */
export async function databaseOutdated(){
  try{return (await rpc<number>('wallet_setup_version'))<REQUIRED_DATABASE_VERSION;}
  catch(err){if(err instanceof SetupRequired)return true;throw err;}
}
