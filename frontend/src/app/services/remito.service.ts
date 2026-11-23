import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { from } from 'rxjs';
export interface ItemRemito {
  producto_id: number;
  cantidad: number;
}

export interface RemitoPayload {
  vendedor_id: number;
  items: ItemRemito[];
}

@Injectable({
  providedIn: 'root',
})
export class RemitoService {
  private apiUrl = 'http://127.0.0.1:3001/api/remitos';

  private electron: any; // Declaramos la variable

  constructor(private http: HttpClient) {
    // Truco infalible para que Angular invoque el require de Electron
    const windowRequire = (window as any).require;
    if (windowRequire) {
      try {
        this.electron = windowRequire('electron');
      } catch (e) {
        console.warn('No se pudo cargar electron');
      }
    } else {
      console.warn('Electron IPC no está disponible. Los PDF nativos no funcionarán.');
    }
  }

  getRemitos(): Observable<any[]> {
    return this.http.get<any[]>(this.apiUrl);
  }

  crearRemito(payload: RemitoPayload): Observable<any> {
    return this.http.post(this.apiUrl, payload);
  }

  getRemitoItems(id: number): Observable<any[]> {
    return this.http.get<any[]>(`${this.apiUrl}/${id}/items`);
  }

  cerrarRemito(id: number, payload: any): Observable<any> {
    return this.http.put(`${this.apiUrl}/${id}/cerrar`, payload);
  }

  reabrirRemito(id: number): Observable<any> {
    return this.http.put(`${this.apiUrl}/${id}/reabrir`, {});
  }

  getLiquidacionRemito(id: number): Observable<any> {
    return this.http.get(`${this.apiUrl}/${id}/liquidacion`);
  }

  editarLiquidacion(id: number, payload: { items: any[]; comision: number }): Observable<any> {
    return this.http.put(`${this.apiUrl}/${id}/editar-liquidacion`, payload);
  }

  editarRemito(id: number, datos: any) {
    return this.http.put(`${this.apiUrl}/${id}`, datos);
  }

  // En frontend/src/app/services/remito.service.ts

  registrarPago(id: number, monto: number): Observable<any> {
    return this.http.put(`${this.apiUrl}/${id}/pagar`, { monto });
  }

  getPagosRemito(id: number): Observable<any[]> {
    return this.http.get<any[]>(`${this.apiUrl}/${id}/pagos`);
  }

  solicitarPdfNativo(idRemito: number, vendedor: string, vista: string): Observable<any> {
    // Definimos el prefijo según qué pestaña esté abierta
    let prefijo = 'Remito';
    if (vista === 'liquidacion') prefijo = 'Liquidacion';
    if (vista === 'pagos') prefijo = 'Historial_Pagos';

    // Si estamos en Electron, mandamos el mensaje con el nombre dinámico
    if (this.electron) {
      return from(
        this.electron.ipcRenderer.invoke('generar-pdf-nativo', {
          nombreArchivo: `${prefijo}_${idRemito}_${vendedor}`,
        }),
      );
    } else {
      // Si estamos en Chrome
      window.print();
      return from([true]);
    }
  }

  getPendientesVendedor(vendedorId: number): Observable<any[]> {
    return this.http.get<any[]>(`http://127.0.0.1:3001/api/vendedores/${vendedorId}/pendientes`);
  }

  liquidarVendedor(vendedorId: number, payload: any): Observable<any> {
    return this.http.post(`http://127.0.0.1:3001/api/vendedores/${vendedorId}/liquidar`, payload);
  }

  // --- Devoluciones parciales ---
  registrarDevolucion(
    vendedorId: number,
    payload: { items: { producto_id: number; cantidad: number }[]; observacion?: string },
  ): Observable<any> {
    return this.http.post(`http://127.0.0.1:3001/api/vendedores/${vendedorId}/devoluciones`, payload);
  }

  getDevolucionesVendedor(vendedorId: number): Observable<any[]> {
    return this.http.get<any[]>(`http://127.0.0.1:3001/api/vendedores/${vendedorId}/devoluciones`);
  }

  anularDevolucion(id: number): Observable<any> {
    return this.http.put(`http://127.0.0.1:3001/api/devoluciones/${id}/anular`, {});
  }

  getDevolucionesRemito(remitoId: number): Observable<any[]> {
    return this.http.get<any[]>(`${this.apiUrl}/${remitoId}/devoluciones`);
  }

  // --- Cuenta corriente por vendedora ---
  getCuentaVendedor(vendedorId: number): Observable<any> {
    return this.http.get<any>(`http://127.0.0.1:3001/api/vendedores/${vendedorId}/cuenta`);
  }

  registrarPagoCuenta(
    vendedorId: number,
    payload: { monto: number; observacion?: string },
  ): Observable<any> {
    return this.http.post(`http://127.0.0.1:3001/api/vendedores/${vendedorId}/pagos`, payload);
  }

  anularPagoCuenta(pagoId: number): Observable<any> {
    return this.http.put(`http://127.0.0.1:3001/api/pagos/${pagoId}/anular`, {});
  }

  // PDF nativo con nombre de archivo libre (en Chrome cae a window.print)
  guardarPdf(nombreArchivo: string): Observable<any> {
    if (this.electron) {
      return from(this.electron.ipcRenderer.invoke('generar-pdf-nativo', { nombreArchivo }));
    }
    window.print();
    return from([true]);
  }
}
