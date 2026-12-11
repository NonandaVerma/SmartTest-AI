"""Payroll persistence models."""

from django.db import models


class PayrollRun(models.Model):
    employee_id = models.IntegerField(null=False)
    gross = models.DecimalField(max_digits=12, decimal_places=2, null=False)
    net = models.DecimalField(max_digits=12, decimal_places=2, null=False)
    reference = models.CharField(max_length=40, unique=True)
    status = models.CharField(max_length=20, blank=False)

    def to_dict(self):
        return {
            "id": self.id,
            "employeeId": self.employee_id,
            "gross": str(self.gross),
            "net": str(self.net),
            "reference": self.reference,
            "status": self.status,
        }
