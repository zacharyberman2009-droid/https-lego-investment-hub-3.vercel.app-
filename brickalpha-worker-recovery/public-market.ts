import { load } from "npm:cheerio@1.1.2";
type Condition = string;
type MarketSource = { source:string; kind:string; value:number; url:string; condition:string; [key:string]:unknown };

export type Sale = { date: string; title: string; price: number; url: string };
export type ResearchItem = {
  id: string; setNumber: string; name: string; condition: Condition;
  currentMarket: number; requestedAt:string; leaseToken:string; marketSources?: MarketSource[]; version: string;
};
type Page = { html: string; url: string };
const ALLOWED_HOSTS = new Set(["www.pricecharting.com", "www.brickeconomy.com", "brickpricewatch.com", "www.bricklink.com", "brickem.io", "www.brickmargin.com"]);

function spaced(html:string) {
  return load(html.replace(/<\/(?:div|span|p|td|strong|small|li|h[1-6]|b|dd|dt)>/gi, "$& "));
}
function price(text: string): number | undefined {
  const m = text.match(/\$\s*([\d,]+(?:\.\d+)?)/);
  return m ? Number(m[1].replaceAll(",", "")) : undefined;
}
function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function exactNumber(number: string) { return new RegExp(`(?<!\\d)${number}(?!\\d)`); }
async function page(url: string, signal?:AbortSignal): Promise<Page> {
  for (let redirect = 0; redirect <= 4; redirect++) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname) || parsed.username || parsed.password || parsed.port) throw new Error("Unapproved market source");
    const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html" }, redirect: "manual", cache: "no-store", signal: signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Market source returned an invalid redirect");
      url = new URL(location, url).href; continue;
    }
    if (response.status !== 200) throw new Error(`${parsed.hostname}: HTTP ${response.status}`);
    const html = await response.text();
    if (html.length < 4000 || html.length > 3000000 || /<title>[^<]*(captcha|access denied|verify|just a moment)/i.test(html)) throw new Error(`${parsed.hostname}: source unavailable`);
    return { html, url };
  }
  throw new Error("Market source returned too many redirects");
}
async function priceCharting(number: string, previous?: string, signal?:AbortSignal): Promise<Page> {
  let result: Page;
  try { result = await page(previous || `https://www.pricecharting.com/search-products?type=prices&q=${number}`,signal); }
  catch (error) { if (!previous || /HTTP (403|429)/.test(String(error))) throw error; result = await page(`https://www.pricecharting.com/search-products?type=prices&q=${number}`,signal); }
  if (new URL(result.url).pathname.startsWith("/game/")) {
    if (exactNumber(number).test(load(result.html)("h1").first().text())) return result;
    result = await page(`https://www.pricecharting.com/search-products?type=prices&q=${number}`, signal);
    if (new URL(result.url).pathname.startsWith("/game/") && exactNumber(number).test(load(result.html)("h1").first().text())) return result;
  }
  const $ = load(result.html);
  const links = new Set($("a[href*='/game/']").toArray().filter(a => exactNumber(number).test($(a).text())).map(a => $(a).attr("href")!));
  if (links.size !== 1) throw new Error("Exact PriceCharting product could not be resolved");
  return page(new URL([...links][0], "https://www.pricecharting.com").href,signal);
}

export function parseSales(html: string, number: string, condition: Condition, now: number): Sale[] {
  const $ = load(html);
  if (!exactNumber(number).test($("h1").first().text())) throw new Error("Completed-sales page identifies a different set");
  const groups = condition === "New/Sealed" ? ["new"] : ["cib", "used", "loose-and-manual"];
  const sales: Sale[] = [], seen = new Set<string>();
  for (const group of groups) {
    $(`.completed-auctions-${group} tr`).each((_, node) => {
      const row = $(node), date = row.find(".date").text().trim(), a = row.find(".title a").first();
      const title = a.text().replace(/\s+/g, " ").trim(), value = price(row.find("td.numeric .js-price").first().text());
      const url = (a.attr("href") || "").split("?")[0], age = (now - Date.parse(`${date}T00:00:00Z`)) / 86400000;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !value || !Number.isFinite(age) || age < 0 || age > 180 || !exactNumber(number).test(title) || seen.has(url)) return;
      seen.add(url);
      if (!/^https:\/\/www\.ebay\.com\/itm\/\d+$/.test(url)) return;
      if (/\b([2-9]\d*\s*(?:pk|pack)|pre[ -]?order|pre[ -]?sale|presale|deposit|reservation|digital|instructions only|only|replacement|light(?:ing)? kit|led kit|empty box|custom|compatible|knock.?off|bulk|bundle|lot of|set of [2-9]|[2-9] ?x|x ?[2-9])\b/i.test(title)) return;
      if (/\b(no|without|missing)\s+(all\s+)?(mini.?fig(?:ure)?s?|figs?|figures?|droids?|pieces?|parts?)\b|build only|ship only|vehicle only|incomplete|\b\d{1,2}%\s*complete/i.test(title)) return;
      if (/\b(?:not|almost|mostly|nearly)\s+(?:100%\s*)?complete\b|\bcomplete\s+(?:except|minus)\b|\b\d{1,2}(?:\.\d+)?%\s*complete\b/i.test(title)) return;
      if (condition === "New/Sealed" && /\b(used|built|assembled|opened|open box|unsealed|new other|not sealed|no box|without box|pieces only|damaged box|box damage|crushed box|sealed bags)\b/i.test(title)) return;
      if (condition !== "New/Sealed" && /\b(sealed|misb|nib|brand new|new in box)\b/i.test(title)) return;
      if (condition !== "New/Sealed" && !/\b(100%|complete|with (?:mini)?figures|w\/\s*(?:mini)?figs)\b/i.test(title)) return;
      sales.push({ date, title, price: value, url });
    });
  }
  return sales.sort((a, b) => b.date.localeCompare(a.date));
}
export function saleMedian(sales: Sale[], now: number) {
  for (const days of [7, 30, 90, 180]) {
    const selected = sales.filter(s => s.price > 0 && Number.isFinite(s.price) && (now - Date.parse(s.date + "T00:00:00Z")) / 86400000 <= days);
    if (selected.length < 3) continue;
    const centre = median(selected.map(s => s.price));
    const mad = median(selected.map(s => Math.abs(s.price - centre)));
    const bound = Math.max(3 * 1.4826 * mad, centre * .30);
    const comps = selected.filter(s => Math.abs(s.price - centre) <= bound);
    if (comps.length >= 5 || (days === 180 && comps.length >= 3)) {
      return { market: Math.round(median(comps.map(s => s.price)) * 100) / 100, comps, windowDays: days, excluded: selected.length - comps.length };
    }
  }
  if (sales.length < 3) throw new Error("Fewer than three recent condition-matched completed sales");
  throw new Error("Too few completed sales after excluding outliers");
}
function brickemContext(input: Page, number: string, condition: Condition, fetchedAt: string): MarketSource {
  const $ = spaced(input.html);
  const canonical = $("link[rel='canonical']").attr("href") || "";
  const title = $("title").text();
  if (!canonical.endsWith("/" + number + "-1") || !exactNumber(number).test(title)) throw new Error("BrickLink aggregate: exact-set mismatch");
  $("script,style,nav,footer").remove();
  const text = $("body").text().replace(/\s+/g, " ");
  const header = text.split("Add to inventory")[0];
  const observedCondition = condition === "New/Sealed" ? "New/Sealed" : "Used";
  const match = header.match(condition === "New/Sealed" ? /New Avg\s*(\$[\d,.]+)/ : /Used Avg\s*(\$[\d,.]+)/);
  if (!match) throw new Error("BrickLink aggregate: source unavailable");
  const value = price(match[1]);
  if (!value || !Number.isFinite(value)) throw new Error("BrickLink aggregate: price unavailable");
  return {
    source: "BrickLink aggregate via brick’em", kind: "estimate", value, url: input.url,
    condition, observedCondition, fetchedAt, label: "Whole-set sold aggregate for context",
    detail: "Public whole-set BrickLink aggregate reported by brick’em. Its individual transactions, age and completeness mix cannot be independently checked here; this reference receives no weight in the exact-condition completed-sale median. Parts-out totals are excluded.",
  };
}

function secondary(source: "BrickEconomy" | "BrickPriceWatch", input: Page, number: string, condition: Condition, fetchedAt: string): MarketSource {
  const $ = spaced(input.html);
  if (!exactNumber(number).test($("h1").first().text())) throw new Error(`${source}: exact-set mismatch`);
  const panel = source === "BrickEconomy" ? $("#ContentPlaceHolder1_PanelSetPricing") : $("body");
  const text = panel.text().replace(/\s+/g, " ").trim();
  const target = source === "BrickEconomy" ? (condition === "New/Sealed" ? /New\/Sealed\s*Value\s*(\$[\d,.]+)/ : /Used\s*Value\s*(\$[\d,.]+)/) : (condition === "New/Sealed" ? /New \/ sealed value\s*(\$[\d,.]+)/ : /Used value\s*(\$[\d,.]+)/);
  let m = text.match(target), observedCondition: string = condition, kind: MarketSource["kind"] = "estimate";
  if (!m) {
    const fallback = source === "BrickEconomy" ? /(?:New\/Sealed\s*Value|Market price)\s*(\$[\d,.]+)/ : /(?:New \/ sealed value|Latest monthly close|Latest estimate)\s*(\$[\d,.]+)/;
    m = text.match(fallback);
    if (!m && source === "BrickEconomy") { m = text.match(/Retail price\s*(\$[\d,.]+)/); kind = "retail"; }
    observedCondition = "New/Sealed";
  }
  if (!m) throw new Error(`${source}: market cross-check unavailable`);
  const value = price(m[1])!;
  const dataAsOf = source === "BrickPriceWatch" ? text.match(/Last market check\s+([^ ]+)/)?.[1] : undefined;
  return { source, label: observedCondition === condition ? "Condition price cross-check" : "Sealed/retail ceiling for context", value, kind, url: input.url, fetchedAt, condition, observedCondition, dataAsOf,
    detail: `${observedCondition === condition ? "Matching-condition secondary estimate" : "Sealed or retail context; not a used-condition valuation"}. ${dataAsOf ? `Source-reported market check: ${dataAsOf}. ` : ""}Completed sales determine the valuation; forecasts and older secondary estimates receive no weight in its median.` };
}


function brickMarginSold(input: Page, number: string, condition: Condition, fetchedAt: string): MarketSource {
  const used=condition==="Used Complete";
  const $ = spaced(input.html);
  if (new URL(input.url).pathname.replace(/\/$/, "") !== "/set/"+number+"-1" || !exactNumber(number).test($("title").text()+" "+$("h1").first().text())) throw new Error("BrickMargin: exact-set mismatch");
  $("script,style,nav,footer").remove();
  const text=$("body").text().replace(/\s+/g," ");
  const section=text.split(/What it actually sold for/i)[1]?.split(/Completed BrickLink transactions over the last six months/i);
  if(!section || section.length<2)throw new Error("BrickMargin: missing sold section");
  const sold=section[0].match(used ? /\bUsed\s*\$([\d,]+(?:\.\d{1,2})?)\s+([\d,]+)\s+sold in six months/i : /\bSealed\s*\$([\d,]+(?:\.\d{1,2})?)\s+([\d,]+)\s+sold in six months/i);
  if(!sold || Number(sold[2].replaceAll(",",""))<3)throw new Error("BrickMargin: insufficient sales");
  const value=Number(sold[1].replaceAll(",",""));
  if(!value || !Number.isFinite(value))throw new Error("Invalid aggregate");
  return {source:"BrickLink sold aggregate via BrickMargin",kind:"sold",value,url:input.url,condition,observedCondition:used?"Used":condition,fetchedAt,setNumber:number,policyBucket:used?"used_benchmark":"bricklink_sold",label:used?"Used market benchmark (completeness unspecified)":"Sealed sales",detail:"Six-month BrickLink aggregate, "+sold[2]+" reported sales."};
}
function economyExact(input:Page,number:string,condition:Condition,fetchedAt:string):MarketSource {
  if(condition!=="New/Sealed")throw new Error("BrickEconomy used estimates cannot establish complete-set condition");
  const $=spaced(input.html);
  if(!exactNumber(number).test($("h1").first().text()))throw new Error("BrickEconomy: exact-set mismatch");
  $("script,style,nav,footer").remove();
  const text=$("body").text().replace(/\s+/g," ");
  const m=text.match(/valued at\s*(\$[\d,.]+)\s*for new and sealed sets/i)||text.match(/(?:current|around|at around)\s*(\$[\d,.]+)\s*for a sealed copy/i);
  let source:MarketSource;
  if(m){const v=price(m[1]);if(!v||!Number.isFinite(v))throw new Error("BrickEconomy: invalid estimate");source={source:"BrickEconomy",kind:"estimate",value:v,url:input.url,condition,observedCondition:condition,fetchedAt};}
  else source=secondary("BrickEconomy",input,number,condition,fetchedAt);
  if(source.kind!=="estimate"||source.observedCondition!==condition||!(source.value>0))throw new Error("BrickEconomy: matching estimate unavailable");
  return {...source,setNumber:number,policyBucket:"brickeconomy",label:"Condition-matched model estimate",detail:"BrickEconomy current sealed model estimate; not a completed sale."};
}
export async function researchMarket(item: ResearchItem) {
  const number=item.setNumber.trim().replace(/-1$/,"");
  if(!/^\d{4,7}$/.test(number))throw new Error("Invalid set number");
  if(!["Used Complete","New/Sealed"].includes(item.condition))throw new Error("Incomplete set requires manual review");
  const now=Date.now(),fetchedAt=new Date(now).toISOString(),signal=AbortSignal.timeout(42000);
  const previous=Array.isArray(item.marketSources)?item.marketSources.find(s=>/^https:\/\/www\.pricecharting\.com\/game\//.test(s.url||""))?.url:undefined;
  const [pc,be,bpw,bm,bex]=await Promise.allSettled([priceCharting(number,previous,signal),item.condition==="New/Sealed"?page("https://www.brickeconomy.com/set/"+number+"-1/",signal):Promise.reject("No complete-set estimate"),page("https://brickpricewatch.com/sets/"+number+"-1",signal),page("https://www.brickmargin.com/set/"+number+"-1",signal),page("https://brickem.io/sets/other/"+number+"-1",signal)]);
  const sources:MarketSource[]=[];
  const problems:string[]=[];
  const add=(bucket:string,settled:PromiseSettledResult<Page>,parse:(p:Page)=>MarketSource)=>{try{if(settled.status==="rejected")throw settled.reason; sources.push(parse(settled.value));}catch(e){problems.push(bucket+": "+(e instanceof Error?e.message:String(e)));}};
  add("BrickLink sold",bm,p=>brickMarginSold(p,number,item.condition,fetchedAt));
  if(item.condition==="New/Sealed") add("BrickEconomy",be,p=>economyExact(p,number,item.condition,fetchedAt));
  if(pc.status==="fulfilled"){try{const sold=saleMedian(parseSales(pc.value.html,number,item.condition,now),now);sources.push({source:"PriceCharting / eBay",kind:"sold",value:sold.market,url:pc.value.url,condition:item.condition,observedCondition:item.condition,setNumber:number,fetchedAt,policyBucket:"ebay_all_channels",comps:sold.comps,label:"Optional eBay completed-sale median",detail:"Correlated eBay bucket; maximum 10% weight."});}catch{/* Optional eBay unavailable. */}}
  if(bpw.status==="fulfilled"){try{sources.push({...secondary("BrickPriceWatch",bpw.value,number,item.condition,fetchedAt),detail:"Context only; underlying provider independence not verified."});}catch{}}
  const used=item.condition==="Used Complete";
  const ebay=sources.find(x=>x.policyBucket==="ebay_all_channels");
  let bl=sources.find(x=>x.policyBucket==="bricklink_sold"||x.policyBucket==="used_benchmark");
  let ref:MarketSource|undefined;
  if(bex.status==="fulfilled"){try{ref=brickemContext(bex.value,number,item.condition,fetchedAt);}catch{}}
  if(!bl && ref && ebay){
    bl={...ref,policyBucket:used?"used_benchmark":"sealed_benchmark",setNumber:number,label:"BrickLink benchmark via brick’em",detail:"Reported whole-set average. Transaction dates and completeness not verified."};
    sources.unshift(bl);
  }else if(ref)sources.push(ref);
  try {
  if(!bl)throw new Error("Source unavailable: no corroborated BrickLink benchmark. "+problems.join("; "));
  const beSource=sources.find(x=>x.policyBucket==="brickeconomy");
  if(used && !ebay)throw new Error("Source unavailable: insufficient complete-set sales");
  if(!beSource && !ebay)throw new Error("Source unavailable: no matching cross-check");
  if(used || !beSource || bl.kind==="estimate"){
    if(!ebay || ebay.value/bl.value<0.65 || ebay.value/bl.value>1.55)throw new Error("Sales and benchmark disagree or insufficient sales");
    if(item.currentMarket>0 && (bl.value/item.currentMarket<0.60 || bl.value/item.currentMarket>1.6))throw new Error("Large benchmark change requires review");
    bl.detail+=" Reduced-confidence estimate checked against condition-matched sales. "+(used?"Used benchmark does not verify completeness. ":"");
  }
  bl.detail+=" Missing non-eBay weights normalized. eBay at most 10%.";
  return {sources};
  } catch (error) {
    if(!(error instanceof Error) || !error.message.startsWith("Source unavailable:"))throw error;
    const fallback=chooseFallback(sources, number, item.condition, ref, fetchedAt);
    if(fallback)return {sources:[fallback]};
    throw error;
  }
}


/** A provisional quote uses one matching source and is always labeled as estimated. */
export function chooseFallback(sources:MarketSource[],number:string,condition:Condition,reference?:MarketSource,fetchedAt?:string):MarketSource|undefined {
  const candidates=[...sources];
  if(reference && !reference.policyBucket)candidates.push({...reference,setNumber:number,policyBucket:condition==="Used Complete"?"used_benchmark":"sealed_benchmark"});
  const priority=["bricklink_sold","used_benchmark","sealed_benchmark","brickeconomy","ebay_all_channels"];
  for(const bucket of priority){
    const s=candidates.find(x=>x.policyBucket===bucket && x.condition===condition && Number.isFinite(x.value) && x.value>0 && x.value<=100000 && (bucket!=="ebay_all_channels" || (Array.isArray(x.comps) && x.comps.length>=3)));
    if(s)return {...s,setNumber:number,fetchedAt:s.fetchedAt||fetchedAt,fallbackEstimate:true,label:"Provisional estimate",detail:"Single-source provisional estimate. "+(bucket==="used_benchmark"?"Used benchmark. Completeness is unspecified. ":bucket==="ebay_all_channels"?"Based on matching completed sales. ":"")+"Further research is needed for a verified valuation."};
  }
  return undefined;
}
