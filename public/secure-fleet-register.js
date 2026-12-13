async function registerSecureFleetDevice(){
const button=$("secureFleetRegisterBtn"),msg=$("secureFleetMsg"),panel=$("fleetSecretPanel"),secretBox=$("fleetDeviceSecret");
const id=$("fleetDeviceId").value.trim(),name=$("fleetDeviceName").value.trim(),role=$("fleetDeviceRole").value;
if(!/^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/.test(id)){msg.textContent="Invalid device ID. Use 3–32 letters, numbers, _ or -.";return;}
if(!name){msg.textContent="Enter a device name.";return;}
if(!me||me.role!=="admin"){msg.textContent="Admin login required.";return;}
if(!window.confirm("Register "+id+" as a secure Fleet API device? This creates a device credential. Continue?"))return;
button.disabled=true;msg.textContent="Checking registration with the secure Fleet API…";panel.classList.add("hidden");secretBox.value="";
try{
const r=await api("/api/fleet/devices",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id,name,role})});
const d=await r.json();
if(!r.ok||!d.ok){
msg.textContent=r.status===409?"This device ID is already registered in Fleet. No key was changed. Use the separate key-rotation procedure only if the existing credential is intentionally being replaced.":(d.error||"Secure registration failed. No credential was displayed.");
return;
}
if(typeof d.secret!=="string"||d.secret.length<32){msg.textContent="The server response did not contain a valid device secret. Contact the administrator; do not retry blindly.";return;}
secretBox.value=d.secret;panel.classList.remove("hidden");
msg.textContent="Secure Fleet registration succeeded for "+d.device.id+". Copy the one-time secret now; it will be cleared when Devices is closed.";
recordActivity("FLEET_DEVICE_REGISTERED","Secure Fleet device registered: "+d.device.id);
}catch(e){msg.textContent="Registration request failed: "+(e?.message||"network error")+". Check Fleet status before retrying.";}
finally{button.disabled=false;}
}
async function copySecureFleetSecret(){
const box=$("fleetDeviceSecret"),msg=$("secureFleetMsg");
if(!box?.value){msg.textContent="No secret is available to copy.";return;}
try{await navigator.clipboard.writeText(box.value);msg.textContent="Secret copied. Store it securely; do not paste it into GitHub or chat.";}
catch(_){box.focus();box.select();msg.textContent="Clipboard access was blocked. The secret is selected; use Ctrl+C and store it securely.";}
}
function clearSecureFleetSecret(){
const box=$("fleetDeviceSecret"),panel=$("fleetSecretPanel");
if(box)box.value="";
panel?.classList.add("hidden");
}


(function(){
const host=document.getElementById("deviceTable");
if(!host||document.getElementById("secureFleetRegistration"))return;
host.insertAdjacentHTML("afterend","<div id=\"secureFleetRegistration\" class=\"fleet-registration\">\n<div class=\"panelTitle\">SECURE FLEET API REGISTRATION</div>\n<p class=\"formhint\">Registers a device with the authenticated Fleet API. This is separate from the inventory list above. The device secret is shown only once; copy it and store it securely. Never add it to firmware source code or GitHub.</p>\n<div class=\"formgrid\">\n<input id=\"fleetDeviceId\" value=\"ROVER-01\" maxlength=\"32\" autocomplete=\"off\" placeholder=\"Fleet device ID\">\n<input id=\"fleetDeviceName\" value=\"DEFENX Rover 01\" maxlength=\"60\" autocomplete=\"off\" placeholder=\"Device name\">\n<select id=\"fleetDeviceRole\"><option value=\"rover\" selected>ROVER</option><option value=\"camera\">CAMERA</option><option value=\"sensor\">SENSOR</option><option value=\"phone\">PHONE</option></select>\n</div>\n<button type=\"button\" id=\"secureFleetRegisterBtn\">SECURELY REGISTER DEVICE</button>\n<div id=\"secureFleetMsg\" class=\"formmsg\" role=\"status\" aria-live=\"polite\"></div>\n<div id=\"fleetSecretPanel\" class=\"hidden\">\n<p><b>ONE-TIME DEVICE SECRET — COPY NOW</b></p>\n<textarea id=\"fleetDeviceSecret\" readonly rows=\"3\" spellcheck=\"false\" autocomplete=\"off\"></textarea>\n<button type=\"button\" id=\"copyFleetSecretBtn\">COPY SECRET</button>\n<small>After copying, store it in a password manager or secure provisioning workflow. Closing this panel clears it. It cannot be retrieved later; key rotation is required if lost.</small>\n</div>\n</div>");
const $=id=>document.getElementById(id);
$("secureFleetRegisterBtn")?.addEventListener("click",registerSecureFleetDevice);
$("copyFleetSecretBtn")?.addEventListener("click",copySecureFleetSecret);
document.querySelectorAll('[data-close="deviceModal"]').forEach(b=>b.addEventListener("click",clearSecureFleetSecret));
})();
