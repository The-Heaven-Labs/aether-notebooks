package executor

import "database/sql"

const demoSchemaSQL = `
CREATE TABLE sales (
  date DATE NOT NULL, region TEXT NOT NULL, channel TEXT NOT NULL,
  product TEXT NOT NULL, revenue REAL NOT NULL, units INTEGER NOT NULL,
  margin REAL NOT NULL
);
CREATE TABLE regions (region TEXT PRIMARY KEY, manager TEXT NOT NULL);
CREATE TABLE products (product TEXT PRIMARY KEY, category TEXT NOT NULL, unit_price REAL NOT NULL);
CREATE INDEX idx_demo_sales_region ON sales(region);
`

// seedDemoSales writes a fixed dataset from a fixed-seed xorshift PRNG. It is
// deliberately not math/rand: the sequence must never change across Go
// releases, or screenshots and tests would drift.
func seedDemoSales(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	regions := []string{"North", "South", "East", "West"}
	managers := []string{"R. Okafor", "L. Mendes", "S. Iyer", "K. Novak"}
	channels := []string{"Direct", "Partner", "Online"}
	products := []struct {
		name     string
		category string
		price    float64
	}{
		{"Atlas Sensor", "Hardware", 240},
		{"Borealis Gateway", "Hardware", 520},
		{"Cirrus Module", "Hardware", 180},
		{"Delta Licence", "Software", 900},
		{"Ember Support", "Services", 310},
	}

	for i, r := range regions {
		if _, err := tx.Exec(`INSERT INTO regions (region, manager) VALUES (?, ?)`, r, managers[i]); err != nil {
			return err
		}
	}
	for _, p := range products {
		if _, err := tx.Exec(`INSERT INTO products (product, category, unit_price) VALUES (?, ?, ?)`, p.name, p.category, p.price); err != nil {
			return err
		}
	}

	stmt, err := tx.Prepare(`INSERT INTO sales (date, region, channel, product, revenue, units, margin) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	state := uint64(0x9E3779B97F4A7C15)
	next := func() uint64 { // xorshift64*
		state ^= state >> 12
		state ^= state << 25
		state ^= state >> 27
		return state * 0x2545F4914F6CDD1D
	}
	months := []string{"2025-01", "2025-02", "2025-03", "2025-04", "2025-05", "2025-06",
		"2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12"}

	for i := 0; i < demoSalesRows; i++ {
		region := regions[next()%uint64(len(regions))]
		channel := channels[next()%uint64(len(channels))]
		product := products[next()%uint64(len(products))]
		month := months[next()%uint64(len(months))]
		units := int64(1 + next()%40)
		weight := 1.0 + float64(len(region))/10.0 + float64(len(channel))/20.0
		revenue := float64(units) * product.price * weight
		margin := 0.18 + float64(next()%30)/100.0
		if _, err := stmt.Exec(month+"-01", region, channel, product.name, revenue, units, margin); err != nil {
			return err
		}
	}
	return tx.Commit()
}
