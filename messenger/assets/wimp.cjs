const fs=require("fs");
for(const [f,needle] of [["dracoworker-9mmlh0V-.js","draco/draco_wasm_wrapper.js"],["glyphworker-DoaYwstb.js","glyph/glyph.js"]]){
  const c=fs.readFileSync(f,"utf8");
  const i=c.indexOf(needle);
  console.log("=== "+f+" around import ===");
  console.log(c.slice(Math.max(0,i-400),i+120));
  console.log("");
}
