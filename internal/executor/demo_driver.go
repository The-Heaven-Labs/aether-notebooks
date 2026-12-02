package executor

import (
	"context"
	"encoding/json"

	"github.com/the-heaven-labs/aether/internal/models"
)

// demoDriver implements ConnectorDriver for the built-in sample dataset.
type demoDriver struct{}

func (demoDriver) Type() models.ConnectorType { return models.ConnectorDemo }

func (demoDriver) ConfigSchema() ConfigSchema {
	return ConfigSchema{Fields: []ConfigField{
		{Name: "dataset", Type: "string", Default: demoDatasetName, Description: "Built-in dataset identifier"},
	}}
}

func (demoDriver) NewExecutor(raw json.RawMessage) (Executor, error) { return NewDemoExecutor() }

func (demoDriver) TestConfig(ctx context.Context, raw json.RawMessage) error { return nil }

func init() { RegisterDriver(demoDriver{}) }
