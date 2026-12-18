// node controller/scripts/make-map.ts <ne_50m_admin_0_countries.geojson> <ne_50m_populated_places_simple.geojson>
//
// Makes controller/src/ui/static/map.json, the map a panel's location is picked on, from Natural
// Earth's 1:50m data (public domain, https://www.naturalearthdata.com; the GeoJSON files are in
// github.com/nvkelso/natural-earth-vector). Only needed again to change the map.
//
// `land` has a list per outline in steps of `unit` degrees: longitude and latitude of the first
// point, then the differences. `cities` has [name, longitude, latitude, rank, …other
// names], the largest first.
import { readFileSync, writeFileSync } from 'node:fs';

type Ring = [number, number][];
interface Feature {
  geometry:
    { type: 'Polygon'; coordinates: Ring[] } | { type: 'MultiPolygon'; coordinates: Ring[][] };
  properties: {
    name: string;
    namepar: string | null;
    nameascii: string;
    ls_name: string | null;
    longitude: number;
    latitude: number;
    scalerank: number;
  };
}
const [countries, places] = process.argv
  .slice(2)
  .map((file) => (JSON.parse(readFileSync(file, 'utf8')) as { features: Feature[] }).features);
if (!countries || !places) throw new Error('give the two GeoJSON files');

const unit = 0.04;
const land: number[][] = [];
for (const { geometry } of countries) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  for (const ring of polygons.flat()) {
    const out: number[] = [];
    let [x, y] = [0, 0];
    for (const [lon, lat] of ring) {
      const [nx, ny] = [Math.round(lon / unit), Math.round(lat / unit)];
      if (out.length && nx === x && ny === y) continue;
      out.push(nx - x, ny - y);
      [x, y] = [nx, ny];
    }
    if (out.length >= 8) land.push(out);
  }
}
const round = (v: number) => Math.round(v * 100) / 100;
const cities = places
  .map(({ properties: p }) => {
    // What a time zone may call it instead: Zurich for Zürich, Kiev for Kyiv. `ls_name` has a
    // number after a name that several cities have.
    const others = [...new Set([p.nameascii, p.namepar, p.ls_name?.replace(/\d+$/, '')])].filter(
      (n) => n && n !== p.name,
    );
    return [p.name, round(p.longitude), round(p.latitude), p.scalerank, ...others] as const;
  })
  .sort((a, b) => a[3] - b[3]);
writeFileSync(
  new URL('../src/ui/static/map.json', import.meta.url),
  `${JSON.stringify({ unit, land, cities })}\n`,
);
console.log(`${land.length} outlines, ${cities.length} cities`);
