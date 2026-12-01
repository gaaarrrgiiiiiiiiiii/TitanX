CREATE TABLE IF NOT EXISTS engine_commands (
    sequence BIGSERIAL PRIMARY KEY,
    payload JSONB NOT NULL,
    committed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_events (
    id BIGSERIAL PRIMARY KEY,
    event_id UUID NOT NULL UNIQUE,
    event_type VARCHAR(50) NOT NULL,
    order_id UUID NOT NULL,
    account_id VARCHAR(100) NOT NULL,
    symbol VARCHAR(20) NOT NULL,
    payload JSONB NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events (order_id);
CREATE INDEX IF NOT EXISTS idx_order_events_account_id ON order_events (account_id);
CREATE INDEX IF NOT EXISTS idx_order_events_symbol_time ON order_events (symbol, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_events_type ON order_events (event_type);

CREATE TABLE IF NOT EXISTS trades (
    id BIGSERIAL PRIMARY KEY,
    trade_id UUID NOT NULL UNIQUE,
    symbol VARCHAR(20) NOT NULL,
    aggressor_order_id UUID NOT NULL,
    aggressor_acct VARCHAR(100) NOT NULL,
    passive_order_id UUID NOT NULL,
    passive_acct VARCHAR(100) NOT NULL,
    fill_price NUMERIC(18,8) NOT NULL,
    fill_quantity BIGINT NOT NULL,
    aggressor_side VARCHAR(4) NOT NULL CHECK (aggressor_side IN ('BUY','SELL')),
    notional_usd NUMERIC(20,2) GENERATED ALWAYS AS (fill_price * fill_quantity) STORED,
    executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trades_symbol_time ON trades (symbol, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_aggressor ON trades (aggressor_acct);
CREATE INDEX IF NOT EXISTS idx_trades_passive ON trades (passive_acct);

CREATE TABLE IF NOT EXISTS accounts (
    account_id VARCHAR(100) PRIMARY KEY,
    display_name VARCHAR(255) NOT NULL,
    permissions TEXT[] NOT NULL DEFAULT ARRAY['READ', 'TRADE'],
    max_position BIGINT NOT NULL DEFAULT 10000,
    max_notional_usd NUMERIC(20,2) NOT NULL DEFAULT 5000000,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE OR REPLACE VIEW account_positions_current AS
    WITH sides AS (
        SELECT aggressor_acct AS account_id, symbol, executed_at,
            CASE WHEN aggressor_side = 'BUY' THEN fill_quantity ELSE -fill_quantity END AS quantity,
            CASE WHEN aggressor_side = 'BUY' THEN notional_usd ELSE -notional_usd END AS notional
        FROM trades
        UNION ALL
        SELECT passive_acct, symbol, executed_at,
            CASE WHEN aggressor_side = 'BUY' THEN -fill_quantity ELSE fill_quantity END,
            CASE WHEN aggressor_side = 'BUY' THEN -notional_usd ELSE notional_usd END
        FROM trades
    )
    SELECT account_id, symbol, SUM(quantity) AS net_position,
        SUM(notional) AS net_notional, MAX(executed_at) AS last_trade_at
    FROM sides
    GROUP BY account_id, symbol;

CREATE TABLE IF NOT EXISTS circuit_breaker_events (
    id BIGSERIAL PRIMARY KEY,
    symbol VARCHAR(20) NOT NULL,
    action VARCHAR(20) NOT NULL CHECK (action IN ('HALT', 'RESUME')),
    reason TEXT,
    triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
