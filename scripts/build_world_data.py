#!/usr/bin/env python3
"""Build tagged, georeferenced district maps from a public Bangladesh OSM PBF."""
import argparse, gzip, json, math, re, unicodedata
from pathlib import Path
import osmium
from shapely import wkb
from shapely.geometry import Point, LineString, Polygon, MultiPolygon, GeometryCollection
from shapely.ops import transform

# Slugs intentionally match real.html's 64-district MAP_REGISTRY.
DISTRICTS = {
"bagerhat":["Bagerhat"],"bandarban":["Bandarban"],"barguna":["Barguna"],
"barisal":["Barishal","Barisal"],"bhola":["Bhola"],"bogura":["Bogura","Bogra"],
"brahmanbaria":["Brahmanbaria"],"chandpur":["Chandpur"],
"chapainawabganj":["Chapainawabganj","Nawabganj"],"chattogram":["Chattogram","Chittagong"],
"chuadanga":["Chuadanga"],"coxsbazar":["Cox's Bazar","Coxs Bazar"],
"cumilla":["Cumilla","Comilla"],"dhaka":["Dhaka"],"dinajpur":["Dinajpur"],
"faridpur":["Faridpur"],"feni":["Feni"],"gaibandha":["Gaibandha"],"gazipur":["Gazipur"],
"gopalganj":["Gopalganj"],"habiganj":["Habiganj"],"jamalpur":["Jamalpur"],
"jashore":["Jashore","Jessore"],"jhalokathi":["Jhalokathi"],"jhenaidah":["Jhenaidah"],
"joypurhat":["Joypurhat"],"khagrachari":["Khagrachhari","Khagrachari"],"khulna":["Khulna"],
"kishoreganj":["Kishoreganj"],"kurigram":["Kurigram"],"kushtia":["Kushtia"],
"lakshmipur":["Lakshmipur","Lakhshmipur"],"lalmonirhat":["Lalmonirhat"],
"madaripur":["Madaripur"],"magura":["Magura"],"manikganj":["Manikganj"],
"meherpur":["Meherpur"],"moulvibazar":["Moulvibazar","Maulvibazar"],
"munshiganj":["Munshiganj"],"mymensingh":["Mymensingh"],"naogaon":["Naogaon"],
"narail":["Narail"],"narayanganj":["Narayanganj"],"narsingdi":["Narsingdi"],
"natore":["Natore"],"netrokona":["Netrokona"],"nilphamari":["Nilphamari"],
"noakhali":["Noakhali"],"pabna":["Pabna"],"panchagarh":["Panchagarh"],
"patuakhali":["Patuakhali"],"pirojpur":["Pirojpur"],"rajbari":["Rajbari"],
"rajshahi":["Rajshahi"],"rangamati":["Rangamati"],"rangpur":["Rangpur"],
"satkhira":["Satkhira"],"shariatpur":["Shariatpur"],"sherpur":["Sherpur"],
"sirajganj":["Sirajganj"],"sunamganj":["Sunamganj"],"sylhet":["Sylhet"],
"tangail":["Tangail"],"thakurgaon":["Thakurgaon"]
}
def normalise_name(name):
    key = re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKD", name or "").encode("ascii","ignore").decode().lower())
    # OSM boundary names can be written as "Dhaka District", "Dhaka Zila", etc.
    for suffix in ("district", "zillah", "zilla", "zila"):
        if key.endswith(suffix):
            key = key[:-len(suffix)]
            break
    return key

ALIAS = {}
for slug, names in DISTRICTS.items():
    for name in names:
        ALIAS[normalise_name(name)] = slug

WIDTH = {"motorway":22,"trunk":16,"primary":12,"secondary":9,"tertiary":7,
         "unclassified":6,"residential":5.5,"living_street":4,"service":3.5,
         "track":2.8,"footway":1.6,"path":1.5,"cycleway":2,"pedestrian":3}
def tags_of(obj): return {t.k:t.v for t in obj.tags}
def valnum(v):
    if not v: return None
    m = re.search(r"[-+]?\d+(?:[.,]\d+)?", str(v))
    return float(m.group(0).replace(",",".")) if m else None
def levels(tags):
    n = valnum(tags.get("building:levels"))
    if n and 0 < n <= 150: return max(1, round(n))
    h = valnum(tags.get("height"))
    return max(1, round(h/3.2)) if h and 2.5 <= h <= 500 else 0
def width(tags):
    n = valnum(tags.get("width"))
    if n and 1 <= n <= 100: return n, "width-tag"
    lanes = valnum(tags.get("lanes"))
    if lanes and 1 <= lanes <= 12: return lanes*3.25+1, "lanes-tag"
    return WIDTH.get(tags.get("highway",""),5), "highway-class-estimate"
def kind(t):
    religion=t.get("religion","")
    if t.get("building")=="mosque" or (t.get("amenity")=="place_of_worship" and religion in ("muslim","islam")): return "mosque"
    if t.get("building") in ("church","cathedral","chapel"): return "church"
    if t.get("building") in ("temple","shrine"): return "temple"
    if t.get("building") or t.get("building:part"): return "building"
    if t.get("highway"): return "road"
    rail=t.get("railway","")
    if rail in ("station","halt","tram_stop","subway_entrance","platform") or t.get("public_transport")=="station": return "station"
    if rail in ("rail","light_rail","subway","tram","narrow_gauge","monorail","funicular","preserved"): return "railway"
    if t.get("waterway"): return "waterway"
    if t.get("natural")=="tree": return "tree"
    if t.get("natural") in ("water","wetland","bay","spring") or t.get("water") or t.get("landuse")=="reservoir": return "water"
    if t.get("leisure") or t.get("natural") in ("wood","grassland","scrub","heath","bare_rock") or t.get("landuse") in ("forest","grass","meadow","farmland","orchard","vineyard","recreation_ground","village_green"): return "green"
    if t.get("landuse") or t.get("natural"): return "land"
    if any(t.get(k) for k in ("amenity","shop","tourism","office","healthcare","public_transport","historic","place")): return "poi"
    if t.get("man_made")=="bridge" or t.get("bridge") not in (None,"no"): return "bridge"
    return None
def area_tag(t):
    return any(t.get(k) for k in ("building","building:part","landuse","leisure","natural","amenity","water","waterway")) or t.get("man_made")=="bridge" or t.get("bridge")=="yes"
def polys(g):
    if isinstance(g, Polygon): return [g]
    if isinstance(g, MultiPolygon): return list(g.geoms)
    if isinstance(g, GeometryCollection):
        return [p for x in g.geoms for p in polys(x)]
    return []
def lines(g):
    if isinstance(g, LineString): return [g]
    if isinstance(g, GeometryCollection): return [l for x in g.geoms for l in lines(x)]
    try:
        from shapely.geometry import MultiLineString
        if isinstance(g, MultiLineString): return list(g.geoms)
    except Exception: pass
    return []
def project_geom(g, lon0, lat0):
    c = max(.01, math.cos(math.radians(lat0)))
    def project(x,y,z=None):
        if hasattr(x,"__iter__"): return ([(a-lon0)*111320*c for a in x], [(lat0-b)*110540 for b in y])
        return ((x-lon0)*111320*c, (lat0-y)*110540)
    return transform(project,g)
def ring(poly, lon0, lat0):
    g=project_geom(poly,lon0,lat0)
    return [[v for xy in g.exterior.coords for v in xy]]
def geom_point(g,lon0,lat0):
    p=g if isinstance(g,Point) else g.representative_point()
    c=max(.01,math.cos(math.radians(lat0)))
    return (p.x-lon0)*111320*c,(lat0-p.y)*110540
def tags_keep(t):
    # Preserve all non-empty OSM tags: building material/roof, names, access,
    # religion, road/rail attributes and future renderer fields.
    return {k:v for k,v in t.items() if v not in (None,"")}

class Boundaries(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.factory=osmium.geom.WKBFactory()
        self.items={}
        self.levels={}
        self.admin_levels={}
        self.named_candidates=[]
    def relation(self,r):
        t=tags_of(r)
        if t.get("boundary")!="administrative":
            return
        level=t.get("admin_level","(missing)")
        self.admin_levels[level]=self.admin_levels.get(level,0)+1
        names=[]
        for field in ("name:en","name","official_name:en","official_name","alt_name:en","alt_name","short_name"):
            value=t.get(field)
            if value:
                names.extend(part.strip() for part in value.split(";") if part.strip())
        for name in names:
            slug=ALIAS.get(normalise_name(name))
            if slug:
                self.named_candidates.append({"id":r.id,"slug":slug,"name":name,"admin_level":level})
                break
    def area(self,a):
        t=tags_of(a)
        if a.from_way() or t.get("boundary")!="administrative":
            return
        # District boundaries are selected by their exact district name. We
        # log admin_level values rather than assuming a globally fixed level.
        # Bangladesh tagging can vary between mapped relations.
        names=[]
        for field in ("name:en","name","official_name:en","official_name","alt_name:en","alt_name","short_name"):
            value=t.get(field)
            if value:
                names.extend(part.strip() for part in value.split(";") if part.strip())
        slug=next((ALIAS[normalise_name(name)] for name in names if normalise_name(name) in ALIAS),None)
        if slug:
            g=wkb.loads(self.factory.create_multipolygon(a),hex=True)
            if not g.is_empty:
                label=t.get("name:en") or t.get("name") or slug
                # Prefer a district-level relation over a same-name subarea.
                new_level=t.get("admin_level","")
                old=self.items.get(slug)
                old_level=self.levels.get(slug,"")
                rank=lambda level: (0 if level=="4" else (1 if level=="5" else 2))
                if old is None or rank(new_level) < rank(old_level):
                    self.items[slug]=(g,label)
                    self.levels[slug]=new_level

class Features(osmium.SimpleHandler):
    def __init__(self,bounds):
        super().__init__(); self.factory=osmium.geom.WKBFactory(); self.bounds=bounds
        self.out={}
        for slug,_ in bounds.values():
            pass
        for slug,(poly,name) in bounds.items():
            self.out[slug]={"b":[],"r":[],"w":[],"l":[],"t":[],"stations":[],
              "featureMeta":{"buildings":[],"roads":[],"railways":[],"waterAreas":[],"waterways":[],
              "greenAreas":[],"landAreas":[],"pois":[],"bridges":[],"trees":[]}}
        self.box={s:g.bounds for s,(g,_) in bounds.items()}
    def node(self,n):
        t=tags_of(n); k=kind(t)
        if k and n.location.valid(): self.emit("node",n.id,t,Point(n.location.lon,n.location.lat),k)
    def way(self,w):
        t=tags_of(w); k=kind(t)
        if not k or (w.is_closed() and area_tag(t)) or k not in ("road","railway","waterway","bridge"): return
        pts=[(n.lon,n.lat) for n in w.nodes if n.location.valid()]
        if len(pts)>=2: self.emit("way",w.id,t,LineString(pts),k)
    def area(self,a):
        t=tags_of(a); k=kind(t)
        if not k or not area_tag(t) or t.get("boundary")=="administrative": return
        g=wkb.loads(self.factory.create_multipolygon(a),hex=True)
        if not g.is_empty: self.emit("area",a.orig_id(),t,g,k)
    def emit(self,typ,oid,t,g,k):
        x0,y0,x1,y1=g.bounds
        for slug,(district,dname) in self.bounds.items():
            bx0,by0,bx1,by1=self.box[slug]
            if x1<bx0 or x0>bx1 or y1<by0 or y0>by1 or not district.intersects(g): continue
            q=g.intersection(district)
            if q.is_empty: continue
            lon0,lat0=geom_point(district,0,0) if False else (district.representative_point().x,district.representative_point().y)
            m=self.out[slug]; fm=m["featureMeta"]
            base={"id":f"{typ}/{oid}","kind":k,"name":t.get("name") or t.get("name:bn") or t.get("name:en"),"tags":tags_keep(t)}
            lv=levels(t)
            if k in ("building","mosque","church","temple"):
                for p in polys(q):
                    coords=ring(p,lon0,lat0)[0]
                    if len(coords)<8: continue
                    m["b"].append([lv,*coords])
                    fm["buildings"].append({**base,"levels":lv or None,"heightMeters":valnum(t.get("height")),"heightSource":"building:levels" if lv and t.get("building:levels") else ("height" if t.get("height") else "unknown"),"buildingType":t.get("building") or k})
                    if k!="building" or any(t.get(x) for x in ("amenity","shop","tourism","healthcare")):
                        px,pz=geom_point(p,lon0,lat0); fm["pois"].append({**base,"x":px,"z":pz,"poiType":k if k!="building" else t.get("amenity") or t.get("shop") or "building"})
                if not polys(q) and isinstance(q,Point):
                    px,pz=geom_point(q,lon0,lat0); fm["pois"].append({**base,"x":px,"z":pz,"poiType":k})
            elif k=="road":
                for l in lines(q):
                    c=project_geom(l,lon0,lat0); xy=[v for p in c.coords for v in p]
                    if len(xy)<4: continue
                    w,src=width(t); m["r"].append([w,*xy])
                    meta={**base,"roadType":t.get("highway"),"widthMeters":w,"widthSource":src,"lanes":valnum(t.get("lanes")),"surface":t.get("surface"),"bridge":t.get("bridge"),"isBridge":t.get("bridge") not in (None,"no","false","0"),"tunnel":t.get("tunnel"),"layer":valnum(t.get("layer")) or 0,"geometry":xy}
                    fm["roads"].append(meta)
                    if t.get("bridge") not in (None,"no"): fm["bridges"].append({**meta,"geometry":xy})
            elif k=="railway":
                for l in lines(q):
                    c=project_geom(l,lon0,lat0); xy=[v for p in c.coords for v in p]
                    if len(xy)>=4:
                        rail_name=" ".join(str(t.get(k,"")) for k in ("name","name:en","network","operator","ref")).lower(); metro=("mrt" in rail_name or "metro" in rail_name or t.get("station")=="subway" or t.get("subway")=="yes" or t.get("railway") in ("subway","light_rail","monorail")); m["t"].append(xy); fm["railways"].append({**base,"railwayType":t.get("railway"),"mode":"metro" if metro else "rail","isElevated":metro or (t.get("bridge") not in (None,"no","false","0")),"electrified":t.get("electrified"),"gauge":t.get("gauge"),"usage":t.get("usage"),"layer":valnum(t.get("layer")) or 0,"geometry":xy})
            elif k=="station":
                px,pz=geom_point(q,lon0,lat0)
                st={"x":px,"z":pz,"name":base["name"] or "Station","type":t.get("railway") or t.get("public_transport"),"tags":base["tags"]}
                m["stations"].append(st); fm["pois"].append({**base,"x":px,"z":pz,"poiType":"station"})
            elif k in ("water","waterway"):
                if k=="water":
                    for p in polys(q):
                        coords=ring(p,lon0,lat0)[0]
                        if len(coords)>=8:
                            m["w"].append(coords); fm["waterAreas"].append({**base,"rings":[coords],"waterType":t.get("water") or t.get("natural") or t.get("landuse")})
                else:
                    for l in lines(q):
                        c=project_geom(l,lon0,lat0); xy=[v for p in c.coords for v in p]
                        if len(xy)>=4: m["l"].append(xy); fm["waterways"].append({**base,"waterwayType":t.get("waterway")})
            elif k in ("green","land"):
                for p in polys(q):
                    coords=ring(p,lon0,lat0)[0]
                    item={**base,"landType":t.get("leisure") or t.get("landuse") or t.get("natural"),"rings":[coords]}
                    fm["greenAreas" if k=="green" else "landAreas"].append(item)
            elif k=="poi":
                px,pz=geom_point(q,lon0,lat0)
                ptype=t.get("amenity") or t.get("shop") or t.get("tourism") or t.get("office") or t.get("healthcare") or t.get("historic") or t.get("place")
                fm["pois"].append({**base,"x":px,"z":pz,"poiType":ptype})
            elif k=="tree":
                px,pz=geom_point(q,lon0,lat0); fm["trees"].append({"x":px,"z":pz,"tags":base["tags"]})

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--pbf",required=True); ap.add_argument("--out",default="world"); ap.add_argument("--district",choices=sorted(DISTRICTS),help="Build only one district while still reading verified district boundaries.")
    args=ap.parse_args()
    p=Path(args.pbf)
    if not p.exists(): raise SystemExit(f"Missing PBF: {p}")
    print("Reading 64 Bangladesh district boundaries...",flush=True)
    bh=Boundaries(); bh.apply_file(str(p),locations=True)
    print(f"Administrative relation levels: {bh.admin_levels}",flush=True)
    print(f"Named district relation candidates: {bh.named_candidates[:80]}",flush=True)
    required_districts=[args.district] if args.district else list(DISTRICTS)
    missing=sorted(set(required_districts)-set(bh.items))
    print(f"Boundary matches: {len(bh.items)}/64; missing={missing}",flush=True)
    if missing: raise SystemExit("Not all 64 district boundaries were matched; no partial world data will be published.")
    print("Extracting tagged OSM features...",flush=True)
    targets=bh.items if not args.district else {args.district:bh.items[args.district]}
    fh=Features(targets); fh.apply_file(str(p),locations=True)
    out=Path(args.out); out.mkdir(parents=True,exist_ok=True)
    manifest={"schemaVersion":2,"source":"OpenStreetMap contributors","license":"ODbL-1.0","districts":{}}
    for slug,m in fh.out.items():
        poly,name=bh.items[slug]; origin=poly.representative_point()
        m["schemaVersion"]=2; m["district"]={"id":slug,"name":name}
        m["georeference"]={"projection":"local-equirectangular","originLon":origin.x,"originLat":origin.y,"units":"metres","axis":"x-east,z-south"}
        fm=m["featureMeta"]
        stats={"buildings":len(m["b"]),"roads":len(m["r"]),"waterAreas":len(m["w"]),"waterways":len(m["l"]),"railways":len(m["t"]),"stations":len(m["stations"]),"greenAreas":len(fm["greenAreas"]),"landAreas":len(fm["landAreas"]),"pois":len(fm["pois"]),"bridges":len(fm["bridges"]),"trees":len(fm["trees"])}
        m["stats"]=stats
        with gzip.open(out/f"{slug}.json.gz","wt",encoding="utf-8",compresslevel=9) as f: json.dump(m,f,ensure_ascii=False,separators=(",",":"))
        manifest["districts"][slug]={"file":f"{slug}.json.gz","name":name,"stats":stats}
        print(slug,stats,flush=True)
    (out/"manifest.json").write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding="utf-8")
if __name__=="__main__": main()
