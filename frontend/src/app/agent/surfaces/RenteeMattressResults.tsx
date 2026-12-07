import type { FC } from 'react';
import type { A2uiNodeViewProps } from '@/app/lib/a2ui/catalog.tsx';
import { arr, num, str } from '@/app/lib/a2ui/props.ts';
import { ExploreContent } from '@/app/lib/a2ui/ExploreContent.tsx';
import { isRecord } from '@/app/lib/util/type-guards.ts';
import { RenteePromptSuggestions } from './RenteePromptSuggestions.tsx';
const money=(n:number)=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0}).format(n);
export const RenteeMattressResults:FC<A2uiNodeViewProps>=({node})=>{
 const products=arr(node.props.products).filter(isRecord);
 return <section className="w-full min-w-0 space-y-6 py-4 text-foreground">
  <header className="space-y-2"><p className="text-xs font-semibold uppercase tracking-widest text-primary">{str(node.props.label)}</p><h2 className="font-serif text-3xl font-semibold sm:text-4xl">{str(node.props.heading)}</h2><p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{str(node.props.summary)}</p></header>
  <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">{products.map(p=><ExploreContent key={str(p.id)} node={node} selection={{productId:str(p.id),productName:str(p.name)}} subject={str(p.name)} className="overflow-hidden rounded-2xl border border-border bg-card transition-colors hover:border-primary/50">
   <article><div className="aspect-[16/9] overflow-hidden bg-muted"><img src={str(p.imageUrl)} alt={str(p.name)+' mattress product image'} loading="lazy" className="h-full w-full object-cover"/></div><div className="space-y-3 p-4"><div><p className="text-xs font-medium text-primary">{str(p.category)}</p><h3 className="font-serif text-xl font-semibold">{str(p.name)}</h3></div><p className="text-sm leading-relaxed text-muted-foreground">{str(p.summary)}</p><dl className="space-y-2 border-y border-border py-3 text-sm"><div><dt className="text-xs text-muted-foreground">Construction</dt><dd>{str(p.construction)}</dd></div><div><dt className="text-xs text-muted-foreground">Feel</dt><dd>{str(p.feel)}</dd></div><div><dt className="text-xs text-muted-foreground">Cooling</dt><dd>{str(p.cooling)}</dd></div><div><dt className="text-xs text-muted-foreground">Available sizes</dt><dd>{arr(p.sizeOptions).map(String).join(', ')||'Check official page'}</dd></div></dl><div className="flex items-end justify-between gap-2"><div><p className="text-xs text-muted-foreground">Starting price snapshot</p><p className="text-xl font-semibold tabular-nums">{num(p.priceFrom)===undefined?'See product page':money(num(p.priceFrom)!)}</p></div><a className="text-sm font-semibold text-primary underline underline-offset-4" href={str(p.url)} target="_blank" rel="noreferrer">Official product page</a></div>{arr(p.matchReasons).length?<ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">{arr(p.matchReasons).map((r,i)=><li key={i}>{String(r)}</li>)}</ul>:null}<p className="text-xs text-muted-foreground">Reference catalogue only · Verify current price and configuration</p></div></article>
  </ExploreContent>)}</div>
  <p className="text-xs text-muted-foreground">Independent contest concept. Not affiliated with or endorsed by Saatva. Prices are dated public-catalogue snapshots, not live quotes.</p>
  <RenteePromptSuggestions prompts={['Compare the best matches for my sleep preferences.','Help me choose a mattress size and check my existing bed base.']}/>
 </section>;
};
