import type {FC} from 'react';
import type {A2uiNodeViewProps} from '@/app/lib/a2ui/catalog.tsx';
import {arr,str} from '@/app/lib/a2ui/props.ts';
import {isRecord} from '@/app/lib/util/type-guards.ts';
import {RenteePromptSuggestions} from './RenteePromptSuggestions.tsx';
const links:Record<string,string>={pillows:'Pillows',mattress_pads:'Mattress pads',toppers:'Mattress toppers',foundations:'Foundations',adjustable_bases:'Adjustable bases',bed_frames:'Bed frames'};
export const RenteeAccessoryGuide:FC<A2uiNodeViewProps>=({node})=>{
 const suggestions=arr(node.props.suggestions).filter(isRecord);
 return <section className="w-full min-w-0 space-y-5 py-4 text-foreground"><p className="text-xs font-semibold uppercase tracking-widest text-primary">{str(node.props.label)}</p><h2 className="font-serif text-3xl font-semibold">Complete your sleep setup</h2><p className="text-sm text-muted-foreground">Mattress size: {str(node.props.mattressSize)||'Not supplied'} · Existing base: {str(node.props.bedBase)||'Not supplied'}</p><div className="grid grid-cols-2 gap-3 sm:grid-cols-3">{suggestions.map((s,i)=><a key={i} href={str(s.url)} target="_blank" rel="noreferrer" className="rounded-xl border border-border bg-card p-4 text-sm font-semibold transition-colors hover:border-primary/50">{links[str(s.category)]||str(s.category)}<span className="mt-2 block text-xs font-normal text-primary underline">Browse official category ↗</span></a>)}</div><p className="rounded-xl bg-muted/50 p-4 text-sm leading-relaxed text-muted-foreground">{str(node.props.note)}</p><p className="text-xs text-muted-foreground">Category links only. Verify dimensions, support requirements, exact compatibility and current prices before purchase.</p><RenteePromptSuggestions prompts={['Help me check what measurements I need for my bed base.','Which accessory categories are most relevant to the setup I described?']}/></section>;
};
