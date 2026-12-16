const logistic=value=>1/(1+Math.exp(-value))
// Shared by the offline builder and runtime. Only numerical weights and
// feature IDs are shipped. No training set, profile, or example is required.
export const normalize=text=>text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ')
export function grams(text) {
  const chars=['\u0002',...Array.from(text).slice(0,512),'\u0003']
  const result=new Set()
  for (let i=0;i<chars.length-1;i++) {
    if (i) result.add(chars[i])
    result.add(chars[i]+chars[i+1])
  }
  return result
}
export function featureId(gram) {
  let hash=2166136261
  for(let i=0;i<gram.length;i++) hash=Math.imul(hash^gram.charCodeAt(i),16777619)
  return hash>>>0
}
export function tinyScore(head,text) {
  let count=0,sum=0
  for (const gram of grams(normalize(text))) {
    const weight=head.weights[featureId(gram)]
    if (weight===undefined) continue
    count++
    sum+=weight
  }
  // Calibration was fitted on character scores rounded to two decimals.
  return count ? +logistic(head.bias+sum/Math.sqrt(count)).toFixed(2) : .5
}
