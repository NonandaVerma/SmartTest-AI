CREATE TABLE employees (
    id            INT PRIMARY KEY AUTO_INCREMENT,
    employee_name VARCHAR(100) NOT NULL,
    email         VARCHAR(150) NOT NULL UNIQUE,
    department    VARCHAR(60),
    hire_date     DATE,
    status        VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'terminated')),
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE payroll_runs (
    id          INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    gross       DECIMAL(12,2) NOT NULL,
    net         DECIMAL(12,2) NOT NULL,
    reference   VARCHAR(40) NOT NULL,
    status      VARCHAR(20) NOT NULL
);

ALTER TABLE payroll_runs ADD CONSTRAINT uq_payroll_reference UNIQUE (reference);
