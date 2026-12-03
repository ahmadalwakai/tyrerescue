// A static Mapbox page for one route: the start point, numbered stops in visiting
// order and a line through them. Nothing is posted back to the app; the page is
// rebuilt when the order changes. Colours follow the booking-type language:
// orange for a stop on time, red for one the plan reaches late, grey when done.

export interface RouteMapStop {
  number: number;
  lat: number;
  lng: number;
  title: string;
  detail: string;
  late: boolean;
  done: boolean;
}

export interface RouteMapInput {
  start: { lat: number; lng: number; label: string };
  stops: RouteMapStop[];
}

// A value placed inside a <script> element must not be able to close it.
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, '');

export function buildRouteMapHtml(token: string, input: RouteMapInput): string {
  return `<!doctype html><html><head>
<meta name="viewport" content="initial-scale=1,maximum-scale=1,user-scalable=no" />
<link href="https://api.mapbox.com/mapbox-gl-js/v3.7.0/mapbox-gl.css" rel="stylesheet" />
<script src="https://api.mapbox.com/mapbox-gl-js/v3.7.0/mapbox-gl.js"></script>
<style>
html,body,#m{margin:0;padding:0;width:100%;height:100%;background:#09090B}
.pin{width:26px;height:26px;border-radius:13px;display:flex;align-items:center;justify-content:center;font:800 12px -apple-system,system-ui,sans-serif;color:#09090B;border:2px solid #09090B;box-shadow:0 2px 8px rgba(0,0,0,.55);box-sizing:border-box}
.pin.ok{background:#FF7A18}.pin.late{background:#FF4D63;color:#fff}.pin.done{background:#71717A;color:#fff}
.pin.start{background:#22C55E;border-radius:6px;font-size:10px}
.mapboxgl-popup-content{background:#18181B;color:#FAFAFA;border:1px solid #27272A;border-radius:10px;padding:8px 10px;font:12px -apple-system,system-ui,sans-serif}
.mapboxgl-popup-tip{display:none}.mapboxgl-popup-close-button{color:#A1A1AA}
.t{font-weight:700;margin-bottom:2px}.d{color:#A1A1AA;line-height:1.35}
#e{position:absolute;left:8px;right:8px;bottom:8px;color:#FCA5A5;font:12px -apple-system,system-ui,sans-serif;display:none}
</style></head><body><div id="m"></div><div id="e"></div>
<script>
var DATA = ${scriptJson(input)};
function esc(s){return (s==null?'':String(s)).replace(/[&<>]/g,function(c){return c==='&'?'&amp;':c==='<'?'&lt;':'&gt;';});}
function fail(text){var el=document.getElementById('e');el.textContent=text;el.style.display='block';}
try {
  mapboxgl.accessToken = ${scriptJson(token)};
  var map = new mapboxgl.Map({container:'m',style:'mapbox://styles/mapbox/dark-v11',center:[DATA.start.lng,DATA.start.lat],zoom:10,attributionControl:false});
  map.on('error', function(){ fail('The map could not load. The stop list is still correct.'); });
  map.on('load', function(){
    var line = [[DATA.start.lng, DATA.start.lat]].concat(DATA.stops.map(function(s){return [s.lng,s.lat];}));
    map.addSource('route',{type:'geojson',data:{type:'Feature',properties:{},geometry:{type:'LineString',coordinates:line}}});
    map.addLayer({id:'route',type:'line',source:'route',paint:{'line-color':'#FF7A18','line-width':3,'line-opacity':0.8,'line-dasharray':[2,1.5]}});
    var startEl=document.createElement('div');startEl.className='pin start';startEl.textContent='S';
    new mapboxgl.Marker({element:startEl}).setLngLat([DATA.start.lng,DATA.start.lat]).setPopup(new mapboxgl.Popup({offset:16}).setHTML('<div class="t">Start</div><div class="d">'+esc(DATA.start.label)+'</div>')).addTo(map);
    DATA.stops.forEach(function(s){
      var el=document.createElement('div');el.className='pin '+(s.done?'done':s.late?'late':'ok');el.textContent=String(s.number);
      new mapboxgl.Marker({element:el}).setLngLat([s.lng,s.lat]).setPopup(new mapboxgl.Popup({offset:16}).setHTML('<div class="t">'+esc(s.title)+'</div><div class="d">'+esc(s.detail)+'</div>')).addTo(map);
    });
    if (line.length > 1) {
      var bounds = line.reduce(function(b,c){return b.extend(c);}, new mapboxgl.LngLatBounds(line[0], line[0]));
      map.fitBounds(bounds,{padding:44,maxZoom:14,duration:0});
    }
  });
} catch (error) { fail('The map could not load. The stop list is still correct.'); }
</script></body></html>`;
}
