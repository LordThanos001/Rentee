import { z } from 'zod';
import { ToolModel, type ToolExecuteContext, type ToolExecuteResult } from '../../agent/agent-library.ts';

const products = [
  { id:'classic', name:'Saatva Classic', category:'Luxury innerspring', construction:'Innerspring with Euro pillow top', feel:'Three comfort choices: Plush Soft, Luxury Firm, and Firm', cooling:'Breathable design; not positioned as the specialist cooling model', positions:['side','back','stomach'], priceFrom:1449, sizeOptions:['Twin','Twin XL','Full','Queen','King','Split King','Cal King','Split Cal King'], url:'https://www.saatva.com/mattresses/saatva-classic/', imageUrl:'/rentee-media/classic-mattress.jpg', summary:'A responsive luxury innerspring with a cushioned Euro pillow top and three comfort levels.', highlights:['Three comfort levels','Two height options','365-night home trial stated on Saatva site','Free in-room delivery and setup stated on Saatva site'] },
  { id:'memory-foam-hybrid', name:'Memory Foam Hybrid', category:'Cooling premium memory foam hybrid', construction:'Memory foam and innerspring hybrid', feel:'Body-contouring memory foam feel with a responsive coil support layer', cooling:'Marketed as a cooling premium memory foam hybrid', positions:['side','back'], priceFrom:1399, sizeOptions:['Twin','Twin XL','Full','Queen','King','Split King','Cal King'], url:'https://www.saatva.com/mattresses/memory-foam-hybrid/', imageUrl:'/rentee-media/memory-foam-hybrid.jpg', summary:'A memory foam and coil hybrid positioned around contouring comfort and cooling.', highlights:['Cooling-focused positioning','Memory foam pressure relief','Responsive innerspring support'] },
  { id:'latex-hybrid', name:'Saatva Latex Hybrid', category:'Organic natural latex hybrid', construction:'Natural latex and innerspring hybrid', feel:'Buoyant, responsive feel rather than deep memory-foam hug', cooling:'Latex construction positioned for breathable, cooling comfort', positions:['back','stomach','side'], priceFrom:1819, sizeOptions:['Twin','Twin XL','Full','Queen','King','Split King','Cal King'], url:'https://www.saatva.com/mattresses/saatva-latex-hybrid/', imageUrl:'/rentee-media/latex-hybrid.jpg', summary:'An organic natural latex hybrid with a buoyant, responsive feel.', highlights:['Natural latex comfort layer','Responsive coil support','Cooling-focused product positioning'] },
  { id:'zenhaven', name:'Zenhaven', category:'Dual-sided natural latex', construction:'Dual-sided natural latex', feel:'Two distinct comfort feels by flipping the mattress', cooling:'Natural latex construction', positions:['side','back','stomach'], priceFrom:2189, sizeOptions:['Twin','Twin XL','Full','Queen','King','Split King','Cal King'], url:'https://www.saatva.com/mattresses/zenhaven/', imageUrl:'/rentee-media/zenhaven-latex.jpg', summary:'A dual-sided natural latex mattress with two comfort surfaces.', highlights:['Flippable design','Two comfort feels','Natural latex'] },
] as const;

const schema = z.object({
 action:z.enum(['search','detail','compare']).describe('Search the reference mattress catalogue, retrieve a product, or compare two to four product IDs.'),
 sleepPosition:z.enum(['side','back','stomach','combination','not_sure']).optional(),
 preferredFeel:z.enum(['plush','medium','firm','responsive','contouring','not_sure']).optional(),
 sleepsHot:z.boolean().optional().describe('Whether the shopper tends to sleep hot.'),
 budgetMax:z.number().positive().optional().describe('Optional approximate budget ceiling in USD; never interpret as credit or financing qualification.'),
 mattressSize:z.string().optional(),
 bedBase:z.enum(['platform','slatted','box_spring','adjustable','floor','buying_new','not_sure']).optional(),
 productId:z.string().optional(),
 productIds:z.array(z.string()).min(2).max(4).optional(),
 limit:z.number().int().min(1).max(4).optional(),
});
type Args=z.infer<typeof schema>;

export class SearchSleepProductsTool extends ToolModel<Args> {
 constructor(){super({name:'searchSleepProducts',description:'Search a curated reference catalogue of Saatva mattresses, or retrieve/compare products. Match on stated preferences as a transparent shortlist, never medical advice or guaranteed fit. PriceFrom values are starting prices observed in the source catalogue and may change; link to official product page for current size/height/comfort pricing. This is an independent contest concept, not affiliated with Saatva. No inventory or checkout access.',parametersSchema:schema,toolType:'function',isStrict:false});}
 async execute(input:Args,_ctx:ToolExecuteContext):Promise<ToolExecuteResult>{
  if(input.action==='detail'){const p=products.find(x=>x.id===input.productId);return {output:JSON.stringify(p?{label:'Saatva public-catalogue reference · price snapshot, verify current price',product:p}:{error:'Product ID not found. Search the reference catalogue for valid IDs.'})};}
  if(input.action==='compare'){const ids=input.productIds??[];const list=ids.map(id=>products.find(p=>p.id===id));if(ids.length<2||list.some(x=>!x))return {output:JSON.stringify({error:'Provide two to four valid productIds from search results.'})};return {output:JSON.stringify({label:'Product comparison · public catalogue reference',products:list,comparisonNote:'Compare construction, stated feel, cooling positioning, size options and published starting prices. These are not personalized or medical recommendations. Prices and configurations can change; verify each product page.'})};}
  const scored=products.map(p=>{let score=0;const reasons:string[]=[];if(input.sleepPosition&&input.sleepPosition!=='not_sure'&&input.sleepPosition!=='combination'&&(p.positions as readonly string[]).includes(input.sleepPosition)){score++;reasons.push('Listed sleep-position filter includes your selected position');}if(input.sleepsHot&&p.cooling.toLowerCase().includes('cool')){score+=2;reasons.push('Cooling-focused product positioning');}if(input.preferredFeel==='medium'&&p.id==='classic'){score++;reasons.push('Classic offers three comfort choices; verify the selected feel on the product page');}if(input.preferredFeel==='plush'&&p.feel.toLowerCase().includes('plush')){score+=2;reasons.push('Includes a plush comfort option');}if(input.preferredFeel==='firm'&&p.feel.toLowerCase().includes('firm')){score+=2;reasons.push('Includes a firm comfort option');}if(input.preferredFeel==='responsive'&&p.feel.toLowerCase().includes('responsive')){score+=2;reasons.push('Responsive feel described in catalogue');}if(input.preferredFeel==='contouring'&&p.feel.toLowerCase().includes('contour')){score+=2;reasons.push('Contouring feel described in catalogue');}if(input.budgetMax!==undefined&&p.priceFrom<=input.budgetMax){score++;reasons.push('Observed starting price is within the entered budget ceiling; selected size price may differ');}return {...p,matchScore:score,matchReasons:reasons};}).sort((a,b)=>b.matchScore-a.matchScore);
  const budgetFiltered=input.budgetMax===undefined?scored:scored.filter(p=>p.priceFrom<=input.budgetMax!);
  const filtered=input.mattressSize?budgetFiltered.filter(p=>(p.sizeOptions as readonly string[]).includes(input.mattressSize!)):budgetFiltered;
  return {output:JSON.stringify({label:'Saatva public catalogue · independent concept shortlist',dataSource:'Public Saatva catalogue pages reviewed 6 December 2026. Starting prices are reference snapshots, not guaranteed live prices.',matchedCount:filtered.length,products:filtered.slice(0,input.limit??4),preferences:{sleepPosition:input.sleepPosition,preferredFeel:input.preferredFeel,sleepsHot:input.sleepsHot,budgetMax:input.budgetMax,mattressSize:input.mattressSize,bedBase:input.bedBase},bedBaseNote:input.bedBase==='adjustable'?'Confirm the selected mattress is compatible with your specific adjustable base on the official product page.':input.bedBase==='slatted'?'Check slat spacing, center support and foundation requirements in the official support guidance.':input.bedBase==='floor'?'Check the retailer’s support and ventilation requirements before placing a mattress directly on the floor.':input.bedBase==='buying_new'?'Compare a compatible foundation, platform frame or adjustable base before ordering.':'Verify your current base condition and product-specific support requirements before ordering',fitNote:'Preference matching is a conversation aid, not a medical or ergonomic assessment. The current product page controls final configuration and price.'})};
 }
}

const accessorySchema=z.object({category:z.enum(['pillows','mattress_pads','toppers','foundations','adjustable_bases','bed_frames']).optional(),mattressSize:z.string().optional(),bedBase:z.string().optional()});
export class SuggestSleepAccessoriesTool extends ToolModel<z.infer<typeof accessorySchema>>{
 constructor(){super({name:'suggestSleepAccessories',description:'Suggest accessory categories to consider based on mattress size and bed-base setup. Do not invent compatibility or prices; verify exact product compatibility on the official site.',parametersSchema:accessorySchema,toolType:'function',isStrict:false});}
 async execute(input:z.infer<typeof accessorySchema>,_ctx:ToolExecuteContext):Promise<ToolExecuteResult>{
  const links={pillows:'https://www.saatva.com/bedding',mattress_pads:'https://www.saatva.com/bedding?types=mattress+pad+and+toppers',toppers:'https://www.saatva.com/bedding?types=mattress+pad+and+toppers',foundations:'https://www.saatva.com/coresite/furniture?types=mattress+foundation',adjustable_bases:'https://www.saatva.com/furniture',bed_frames:'https://www.saatva.com/furniture'};
  const categories=input.category?[input.category]:Object.keys(links) as (keyof typeof links)[];
  return {output:JSON.stringify({label:'Accessory browsing guide · verify fit and current pricing',mattressSize:input.mattressSize??'Not supplied',bedBase:input.bedBase??'Not supplied',suggestions:categories.map(category=>({category,url:links[category]})),note:'These are category links only. Confirm exact dimensions, support requirements, compatibility and current prices on the official product pages. No accessory bundle or purchase is created.'})};
 }
}

/**
 * Builds a customer-ready enquiry and purchase handoff from details the visitor
 * has chosen to share. This tool prepares a draft only; it does not transmit,
 * persist, or submit customer information to Saatva or any external service.
 */
const handoffSchema = z.object({
  intent: z.enum(['purchase', 'showroom', 'product_question']),
  productId: z.enum(['classic', 'memory-foam-hybrid', 'latex-hybrid', 'zenhaven']).optional(),
  mattressSize: z.string().max(40).optional(),
  customerName: z.string().max(100).optional(),
  contactEmail: z.string().email().max(254).optional(),
  question: z.string().max(1000).optional(),
  includeContactDetails: z.boolean().default(false).describe('Only include name/email in the draft when the visitor explicitly agrees.'),
});
type HandoffArgs = z.infer<typeof handoffSchema>;

const productPages: Record<NonNullable<HandoffArgs['productId']>, string> = {
  classic: 'https://www.saatva.com/mattresses/saatva-classic/',
  'memory-foam-hybrid': 'https://www.saatva.com/mattresses/memory-foam-hybrid/',
  'latex-hybrid': 'https://www.saatva.com/mattresses/saatva-latex-hybrid/',
  zenhaven: 'https://www.saatva.com/mattresses/zenhaven/',
};

export class PrepareCustomerHandoffTool extends ToolModel<HandoffArgs> {
  constructor() {
    super({
      name: 'prepareCustomerHandoff',
      description: 'Prepare a clearly labelled customer enquiry draft and an official next-step link. Use only details the visitor supplied. Include name/email only with explicit consent. This does not send, save, submit, book or create a retailer lead; the visitor must follow the official link and submit directly there.',
      parametersSchema: handoffSchema,
      toolType: 'function',
      isStrict: false,
    });
  }

  async execute(input: HandoffArgs, _ctx: ToolExecuteContext): Promise<ToolExecuteResult> {
    const productUrl = input.productId ? productPages[input.productId] : undefined;
    const destinationUrl = input.intent === 'showroom'
      ? 'https://www.saatva.com/locations/'
      : input.intent === 'purchase' && productUrl
        ? productUrl
        : 'https://www.saatva.com/help/';
    const destinationLabel = input.intent === 'showroom'
      ? 'Official showroom locator'
      : input.intent === 'purchase' && productUrl
        ? 'Official product page'
        : 'Official customer support and help';
    const lines = [
      'CUSTOMER ENQUIRY DRAFT — NOT SUBMITTED',
      input.customerName ? `Name: ${input.customerName}` : undefined,
      input.includeContactDetails && input.contactEmail ? `Contact email: ${input.contactEmail}` : undefined,
      input.productId ? `Product: ${products.find(p => p.id === input.productId)?.name ?? input.productId}` : undefined,
      input.mattressSize ? `Mattress size: ${input.mattressSize}` : undefined,
      input.question ? `Question: ${input.question}` : undefined,
      '',
      'Please confirm current product configuration, pricing, availability, delivery and applicable policies directly with the retailer.',
    ].filter((line): line is string => Boolean(line));
    return {
      output: JSON.stringify({
        status: 'draft_prepared_not_submitted',
        title: 'Your next step is ready',
        enquiryDraft: lines.join('\n'),
        destinationLabel,
        destinationUrl,
        privacyDisclosure: 'This draft is shown in this chat only. Rentee has not sent it to Saatva, created a retailer lead, stored it in a CRM, booked a showroom visit or placed an order. Follow the official link and submit any enquiry directly with the retailer. Contact details are included only when you explicitly opted in.',
        nextSteps: input.intent === 'showroom'
          ? ['Use the official locator to choose a Viewing Room.', 'Check current hours and visit details with the retailer.']
          : input.intent === 'purchase'
            ? ['Select your exact size, height and comfort configuration.', 'Verify current price, delivery terms and trial/warranty terms.', 'Complete checkout on the official retailer website.']
            : ['Open the official help page.', 'Copy the enquiry draft into the retailer’s official contact channel if appropriate.'],
      }),
    };
  }
}
