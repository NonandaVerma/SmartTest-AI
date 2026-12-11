"""Payroll microservice. Consumed by the ColdFusion backend over HTTP."""

from flask import Flask, jsonify, request

from models import PayrollRun
from calculator import calculate_net_pay

app = Flask(__name__)


@app.route("/api/payroll/runs", methods=["GET"])
def list_payroll_runs():
    runs = PayrollRun.objects.all()
    return jsonify([run.to_dict() for run in runs])


@app.route("/api/payroll/calculate", methods=["POST"])
def calculate_payroll():
    payload = request.get_json()

    employee_id = payload.get("employeeId")
    if not employee_id:
        raise ValueError("Employee id is required")

    gross = payload.get("grossAmount")
    if gross is None:
        raise ValueError("Gross amount is required")

    if gross < 0:
        raise ValueError("Gross amount must be greater than zero")

    net = calculate_net_pay(gross)
    run = PayrollRun.objects.create(employee_id=employee_id, gross=gross, net=net)

    return jsonify(run.to_dict()), 201
