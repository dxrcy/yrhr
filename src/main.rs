use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use chrono::NaiveDate;
use reqwest::Client;
use scraper::{Html, Selector};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

const USER_AGENT: &str = "curl/8.17.0";
const TARGET_CATEGORY: &str = "Hard waste, bundled branches and metals";
const ADDRESS_CACHE: &str = "addresses.json";
const DATE_CACHE: &str = "dates.json";

#[tokio::main]
async fn main() -> Result<()> {
    let client = Client::builder().user_agent(USER_AGENT).build()?;

    let addresses = load_or_fetch_addresses(&client).await?;

    let mut results = load_or_fetch_dates(&client, &addresses)
        .await
        .with_context(|| "getting address dates")?;

    sort_dates(&mut results);

    print_section("RESULTS: ADDRESSES");
    for (address, date) in &results {
        println!(
            "{}\t({}, {})\t{}",
            date, address.lat, address.lon, address.line
        );
    }

    let mut results_unique = results.clone();
    remove_duplicate_dates(&mut results_unique);

    print_section("RESULTS: DATES");
    for (address, date) in &results_unique {
        println!("{}\t{}", date, address.line);
    }

    print_section("RESULTS: MAP");
    create_visualization(&results).with_context(|| "creating visualization")?;

    print_hr();
    println!();
    println!();

    Ok(())
}

fn create_visualization(results: &[(Address, NaiveDate)]) -> Result<()> {
    use geojson::{Feature, FeatureCollection, GeoJson, Geometry, Value};

    const AVAILABLE_COLORS: &[&str] = &[
        "#ff0000", "#ff8800", "#ffff00", "#44ff00", "#00aa22", "#00cccc", "#0000ff", "#8800ff",
        "#ff00ff",
    ];

    let mut features = Vec::new();
    let mut colors = HashMap::<NaiveDate, String>::new();

    for (address, date) in results {
        let len = colors.len();
        let color: &str = &colors
            .entry(*date)
            .or_insert_with(|| AVAILABLE_COLORS[len].to_string());

        let date_str = date.format("%Y-%m-%d").to_string();

        let properties: [(String, serde_json::Value); _] = [
            ("color".to_string(), color.into()),
            ("label".to_string(), date_str.into()),
        ];

        features.push(Feature {
            geometry: Some(Geometry::new(Value::Point(vec![address.lon, address.lat]))),
            properties: Some(properties.into_iter().collect()),
            ..Default::default()
        });
    }

    let geo = GeoJson::from(FeatureCollection {
        features,
        ..Default::default()
    });

    fs::write("points.geojson", geo.to_string()).with_context(|| "writing geojson file")?;

    Ok(())
}

fn print_section(section: &str) {
    println!();
    print_hr();
    println!(" {}", section);
}
fn print_hr() {
    print!("*****************");
}
fn print_label(label: &str) {
    print!("\t{:10}: ", label);
}

async fn get_regions(client: &Client) -> Result<Vec<(String, String)>> {
    let mut regions = Vec::new();

    let url = "https://australia-streets.openalfa.com/shire-of-yarra-ranges";
    let base_url = "https://australia-streets.openalfa.com";

    let res = client
        .get(url)
        .send()
        .await
        .with_context(|| "sending request")?;
    if !res.status().is_success() {
        bail!("response status not ok: {}", res.status());
    }
    let text = res.text().await.with_context(|| "reading response text")?;

    let fragment = Html::parse_document(&text);
    let selector = Selector::parse(".columns > ul > li > a").expect("parsing const html selector");

    for element in fragment.select(&selector) {
        let name: String = element.text().collect();
        let href = element
            .attr("href")
            .with_context(|| "missing `href` tag on `<a>`")?;
        regions.push((name, base_url.to_string() + href));
    }

    Ok(regions)
}

async fn get_region_address_searches(
    client: &Client,
    regions: &[(String, String)],
) -> Result<Vec<String>> {
    let mut searches = Vec::new();

    for (name, url) in regions {
        print_label("region");
        println!("{}", name);

        let res = client
            .get(url)
            .send()
            .await
            .with_context(|| "sending request")?;
        if !res.status().is_success() {
            bail!("response status not ok: {}", res.status());
        }
        let text = res.text().await.with_context(|| "reading response text")?;

        let fragment = Html::parse_document(&text);
        let selector = Selector::parse(".street-columns > ul > li > label")
            .expect("parsing const html selector");

        for element in fragment.select(&selector) {
            let label: String = element.text().collect();
            searches.push(format!("{} {}", label, name).to_lowercase());
        }
    }

    Ok(searches)
}

async fn fetch_searches(client: &Client) -> Result<Vec<String>> {
    print_section("FINDING: REGIONS");
    let regions = get_regions(client)
        .await
        .with_context(|| "getting regions")?;

    print_section("FINDING: ADDRESSES");
    get_region_address_searches(client, &regions)
        .await
        .with_context(|| "getting region address searches")
}

async fn load_or_fetch_addresses(client: &Client) -> Result<Vec<Address>> {
    let cache_path = Path::new(ADDRESS_CACHE);

    let mut cache = match load_cache::<AddressCache>(cache_path)? {
        Some(mut cache) => {
            print_section("LOADED: ADDRESSES");
            print_label("cached");
            println!("{} / {}", cache.results.len(), cache.searches.len());

            if cache.searches.is_empty() {
                cache.searches = fetch_searches(client).await?;
            }

            cache
        }
        None => {
            let searches = fetch_searches(client).await?;
            let cache = AddressCache {
                searches,
                results: Vec::new(),
            };

            if !cache.searches.is_empty() {
                save_cache(cache_path, &cache)?;
            }

            cache
        }
    };

    fetch_missing_addresses(client, cache_path, &mut cache)
        .await
        .with_context(|| "getting addresses")?;

    let addresses_by_search: HashMap<&str, Option<&Address>> = cache
        .results
        .iter()
        .map(|result| (result.search.as_str(), result.address.as_ref()))
        .collect();

    let addresses = cache
        .searches
        .iter()
        .filter_map(|search| {
            addresses_by_search
                .get(search.as_str())
                .and_then(|address| address.cloned())
        })
        .collect();

    Ok(addresses)
}

fn load_cache<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    if !path.exists() {
        return Ok(None);
    }

    let text =
        fs::read_to_string(path).with_context(|| format!("reading cache `{}`", path.display()))?;
    let cache: T = serde_json::from_str(&text)
        .with_context(|| format!("parsing cache `{}`", path.display()))?;

    Ok(Some(cache))
}

fn save_cache<T: Serialize>(path: &Path, cache: &T) -> Result<()> {
    let json = serde_json::to_string_pretty(cache)
        .with_context(|| format!("serializing cache `{}`", path.display()))?;
    write_atomic(path, &json).with_context(|| format!("writing cache `{}`", path.display()))
}

fn write_atomic(path: &Path, contents: &str) -> Result<()> {
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, contents).with_context(|| "writing temporary cache file")?;
    fs::rename(&tmp_path, path).with_context(|| "renaming temporary cache file")?;
    Ok(())
}

async fn fetch_missing_addresses(
    client: &Client,
    cache_path: &Path,
    cache: &mut AddressCache,
) -> Result<()> {
    let completed: HashSet<String> = cache
        .results
        .iter()
        .map(|result| result.search.clone())
        .collect();

    let pending: Vec<String> = cache
        .searches
        .iter()
        .filter(|search| !completed.contains(*search))
        .cloned()
        .collect();

    for (i, search) in pending.iter().enumerate() {
        if i > 0 {
            println!();
        }

        print_label("search");
        println!("{}", search);

        let address = get_address_id(client, search)
            .await
            .with_context(|| "getting address id")?;

        match &address {
            Some(address) => {
                print_label("address");
                println!("{}", address.line);
                print_label("id");
                println!("{}", address.id);
            }
            None => {
                print_label("FAILED");
                println!("address not found");
            }
        }

        cache.results.push(AddressResult {
            search: search.clone(),
            address,
        });

        save_cache(cache_path, cache)?;
    }

    Ok(())
}

async fn load_or_fetch_dates(
    client: &Client,
    addresses: &[Address],
) -> Result<Vec<(Address, NaiveDate)>> {
    let cache_path = Path::new(DATE_CACHE);
    let unique_address_ids: HashSet<&str> =
        addresses.iter().map(|address| address.id.as_str()).collect();

    let mut cache = match load_cache::<DateCache>(cache_path)? {
        Some(cache) => {
            print_section("LOADED: DATES");
            print_label("cached");
            println!("{} / {}", cache.results.len(), unique_address_ids.len());
            cache
        }
        None => {
            print_section("FINDING: DATES");
            DateCache {
                results: Vec::new(),
            }
        }
    };

    let completed: HashSet<String> = cache
        .results
        .iter()
        .map(|result| result.address_id.clone())
        .collect();

    let mut seen = HashSet::new();
    let pending: Vec<&Address> = addresses
        .iter()
        .filter(|address| {
            !completed.contains(&address.id) && seen.insert(address.id.as_str())
        })
        .collect();

    for (i, address) in pending.iter().enumerate() {
        if i > 0 {
            println!();
        }

        print_label("address");
        println!("{}", address.line);

        let date = get_pickup_date(client, &address.id)
            .await
            .with_context(|| "getting pickup date")?;

        match date {
            Some(date) => {
                print_label("date");
                println!("{}", date);
            }
            None => {
                print_label("FAILED");
                println!("pickup not available or not found");
            }
        }

        cache.results.push(DateResult {
            address_id: address.id.clone(),
            date,
        });

        save_cache(cache_path, &cache)?;
    }

    let dates_by_id: HashMap<&str, Option<NaiveDate>> = cache
        .results
        .iter()
        .map(|result| (result.address_id.as_str(), result.date))
        .collect();

    let results = addresses
        .iter()
        .filter_map(|address| {
            let date = dates_by_id.get(address.id.as_str()).cloned().flatten()?;
            Some((address.clone(), date))
        })
        .collect();

    Ok(results)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Address {
    id: String,
    line: String,
    lat: f64,
    lon: f64,
}

#[derive(Debug, Serialize, Deserialize)]
struct AddressResult {
    search: String,
    /// `None` means the search returned no matching address.
    address: Option<Address>,
}

#[derive(Debug, Serialize, Deserialize)]
struct AddressCache {
    searches: Vec<String>,
    results: Vec<AddressResult>,
}

#[derive(Debug, Serialize, Deserialize)]
struct DateResult {
    address_id: String,
    /// `None` means no pickup date was available for this address.
    date: Option<NaiveDate>,
}

#[derive(Debug, Serialize, Deserialize)]
struct DateCache {
    results: Vec<DateResult>,
}

fn sort_dates(results: &mut Vec<(Address, NaiveDate)>) {
    results.sort_by_key(|(_, date)| *date);
}

fn remove_duplicate_dates(results: &mut Vec<(Address, NaiveDate)>) {
    let mut dates = HashSet::<NaiveDate>::new();
    results.retain(|(_, date)| dates.insert(*date));
}

async fn get_address_id(client: &Client, search: &str) -> Result<Option<Address>> {
    let url = "https://www.yarraranges.vic.gov.au/api/v1/myarea/search?keywords=".to_string()
        + &search.replace(" ", "%20");

    let res = client
        .get(url)
        .send()
        .await
        .with_context(|| "sending request")?;
    if !res.status().is_success() {
        bail!("response status not ok: {}", res.status());
    }
    let text = res.text().await.with_context(|| "reading response text")?;

    let json: serde_json::Value =
        serde_json::from_str(&text).with_context(|| "parsing response json")?;
    let Some(data) = json
        .get("Items")
        .with_context(|| "missing json key `Items`")?
        .get(0)
    else {
        // Address didn't match
        return Ok(None);
    };

    let id = data
        .get("Id")
        .with_context(|| "missing json key `Id`")?
        .as_str()
        .with_context(|| "invalid json type for value of key `Id`")?
        .to_string();
    let line = data
        .get("AddressSingleLine")
        .with_context(|| "missing json key `AddressSingleLine`")?
        .as_str()
        .with_context(|| "invalid json type for value of key `AddressSingleLine`")?
        .to_string();

    let lat_lon = data
        .get("LatLon")
        .with_context(|| "missing json key `LatLon`")?
        .as_array()
        .with_context(|| "invalid json type for value of key `LatLon`")?;
    let lat = lat_lon
        .get(0)
        .with_context(|| "missing json item in value of key `LatLon`")?
        .as_f64()
        .with_context(|| "invalid json type for value of key `LatLon`")?;
    let lon = lat_lon
        .get(1)
        .with_context(|| "missing json item in value of key `LatLon`")?
        .as_f64()
        .with_context(|| "invalid json type for value of key `LatLon`")?;

    Ok(Some(Address { id, line, lat, lon }))
}

async fn get_pickup_date(client: &Client, id: &str) -> Result<Option<NaiveDate>> {
    let url = "https://www.yarraranges.vic.gov.au/ocapi/Public/myarea/wasteservices?ocsvclang=en-AU&pageLink=/Our-services/Waste/Find-your-waste-collection-and-burning-off-dates&geolocationid="
           .to_string() + &id;

    let res = client
        .get(url)
        .send()
        .await
        .with_context(|| "sending request")?;
    if !res.status().is_success() {
        bail!("response status not ok: {}", res.status());
    }
    let text = res.text().await.with_context(|| "reading response text")?;

    let json: serde_json::Value =
        serde_json::from_str(&text).with_context(|| "parsing response json")?;
    let content = json.get("responseContent").unwrap().as_str().unwrap();

    find_date_in_content(&content)
}

fn find_date_in_content(content: &str) -> Result<Option<NaiveDate>> {
    let fragment = Html::parse_document(content);
    let selector = Selector::parse("article").unwrap();

    for element in fragment.select(&selector) {
        let selector = Selector::parse("h3").unwrap();
        let header = element.select(&selector).next().unwrap();
        let header_text: String = header.text().collect();

        if header_text != TARGET_CATEGORY {
            continue;
        }

        let selector = Selector::parse(".next-service").unwrap();
        let body = element.select(&selector).next().unwrap();
        let body_text: String = body.text().collect();
        let body_trimmed = body_text.trim();

        if let Some(date) = parse_pickup_date(body_trimmed) {
            return Ok(Some(date));
        }

        match body_trimmed {
            "Not available at this address" | "No service at this address" => (),
            _ => {
                bail!("unexpected body for pickup date: {}", body_trimmed);
            }
        }

        return Ok(None);
    }

    Ok(None)
}

fn parse_pickup_date(string: &str) -> Option<NaiveDate> {
    let formats = ["%d %B %Y", "%a %d/%m/%Y", "%d/%m/%Y"];
    for format in formats {
        if let Ok(date) = NaiveDate::parse_from_str(string, format) {
            return Some(date);
        }
    }
    None
}
