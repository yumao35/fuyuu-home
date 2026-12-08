const fs=require("fs");
for(const f of ["dracoworker-9mmlh0V-.js","glyphworker-DoaYwstb.js","geometryworker-WyEueJn9.js","collisionworker-eT5h7hIA.js","msdfworker-DGxypdow.js"]){
  const c=fs.readFileSync(f,"utf8");
  console.log("=== "+f+" ("+c.length+" chars) ===");
  console.log(c.slice(0,320).replace(/\n/g," "));
  const imps=[...c.matchAll(/import\(([^)]{0,80})\)/g)].map(m=>m[1]);
  if(imps.length) console.log("  dynamic imports:", JSON.stringify(imps));
  console.log("");
}
