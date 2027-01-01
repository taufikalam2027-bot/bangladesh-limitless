# Bangladesh Limitless — Real-world 64-district data

## Audit of the current map files

The current compact map format is a geometry-only format with these root arrays:

- `b`: building-footprint polygons. The first number is consumed by the current renderer as a storey count; the remaining values are local X/Z coordinates.
- `r`: road centre-lines. The first number is a width value; the remaining values are local X/Z coordinates.
- `w`: water-area outlines.
- `l`: waterway/linear-water geometry.
- `t`: railway geometry.

The sampled files contain no root-level `features`, `tags`, `names`, `amenities`, or geographic reference/origin.

Verified samples from the repository:
| File | Buildings | Roads | Water areas | Water lines | Rail paths |
|---|---:|---:|---:|---:|---:|
| `Meherpur.JSON` | 23,709 | 4,154 | 180 | 30 | 4 |
| `maps/chuadanga.json` | 23,027 | 3,751 | 354 | 42 | 46 |
| `maps/dhaka-west.json` | 1,357 | 26 | 14 | 5 | 0 |
| `maps/lalbagh.json` | 786 | 73 | 1 | 0 | 0 |

In `maps/chuadanga.json`, the first building value is zero for 23,016 of 23,027 footprints. The other 11 have values 1, 2, 3 or 5. Therefore the current file cannot truthfully provide floor counts for most buildings. It also cannot distinguish a mosque from a home, school, shop or warehouse because the relevant OSM tags were discarded before export.

## Correct source data for the full world

The next data build must preserve the full OpenStreetMap tags and geographic coordinates, instead of relying only on the compact arrays. The official Geofabrik Bangladesh extract provides a country-wide `.osm.pbf` feed; it is suitable for processing on a cloud runner so the 340 MB source does not need to be downloaded onto the user's laptop.

Satellite imagery can be used only when its licence permits tracing and derivative mapping. Google Maps Platform terms prohibit scraping/exporting satellite tiles and creating external map features or 3D models by tracing Google imagery. OpenAerialMap imagery is published under CC-BY 4.0 and is available for tracing into OpenStreetMap where coverage exists. ESA WorldCover's 10 m land-cover data can help classify broad forest, vegetation, water and cropland areas, but it cannot identify an individual mosque, count floors or replace detailed building footprints.

## Required enriched district schema

Each district output should retain the existing `b/r/w/l/t` arrays for compatibility and add:

- `georeference`: geographic origin and local-metre projection, so the map can be aligned accurately and later connected to real coordinates.
- `featureMeta.buildings`: OSM ID, full relevant tags, building type, name, `building:levels`, `height`, roof information, and a clear `heightSource` value. Unknown heights must remain unknown, not be invented.
- `featureMeta.roads`: road class, name/ref, lanes, tagged width, surface, bridge/tunnel/layer, and whether a displayed width is tagged or estimated from road class.
- `featureMeta.railways` and `stations`: rail type, station/halt/metro-stop identity, names, electrification, gauge and layer.
- `featureMeta.waterAreas` and `waterways`: lakes, canals, rivers, reservoirs and other mapped water.
- `featureMeta.greenAreas` and `landAreas`: parks, playgrounds, sports fields, forests, farmland, wetlands, industrial/residential land-use and their original tags.
- `featureMeta.pois`: mosques, temples, churches, schools, hospitals, markets, government facilities and other named amenities.
- `featureMeta.bridges` and `trees`: bridge metadata and explicitly mapped tree locations.

A mosque should be classified from mapped facts such as `amenity=place_of_worship` with `religion=muslim`, or `building=mosque`; generic building footprints must not be guessed to be mosques. The same evidence-based rule applies to schools, markets and other structures.

## Visualisation rules

1. Keep mapped road and rail geometry in its actual position; do not invent connectors or shorten tracks.
2. Put a 3D building on its mapped footprint, preserving its footprint orientation.
3. Use tagged floor counts/heights when present. When absent, mark the height as unknown and use a clearly identified visual fallback only.
4. Render parks, fields, forests, water and built-up areas from their own polygons, not from random scattering.
5. Keep named places and their tags attached to the corresponding geometry.
6. Preserve OpenStreetMap attribution and the applicable ODbL notices in the game.

This document records the source-data limitation and the target contract. It does not claim that the 64 enriched district files have already been generated.
