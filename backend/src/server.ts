import express from "express";
import cors from "cors";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import path from "path";
import fs from "fs";

interface Product {
  id: number;
  codigo: string;
  categoria: string;
  material: string;
  medida: string;
  nombre: string;
  precio: number;
  stock_real: number;
  stock_disponible: number;
}

const app = express();

// ============================================================
// CARGA DE CONFIGURACIÓN CENTRAL (AHORA DINÁMICA)
// ============================================================
// 1. Definimos la ruta segura (AppData en prod, o la carpeta del proyecto en dev)
const rutaSegura = process.env.USER_DATA_PATH || path.join(__dirname, "..");

// 2. Dónde está el config de fábrica y dónde va a vivir el editable
const rutaConfigOriginal = path.join(__dirname, "..", "config.json");
const rutaConfigDinamica = path.join(rutaSegura, "config.json");

let CONFIG: any = {};

try {
  // 3. Si no existe en AppData (primera vez que se abre el instalador), lo copiamos
  if (!fs.existsSync(rutaConfigDinamica)) {
    if (fs.existsSync(rutaConfigOriginal)) {
      fs.copyFileSync(rutaConfigOriginal, rutaConfigDinamica);
    } else {
      fs.writeFileSync(rutaConfigDinamica, "{}");
    }
  }

  // 4. Leemos siempre desde la ruta dinámica (editable)
  const raw = fs.readFileSync(rutaConfigDinamica, "utf-8");
  CONFIG = JSON.parse(raw);
  console.log(`✅ Config cargada: ${CONFIG.negocio?.nombre}`);
} catch (e) {
  console.error("❌ No se pudo inicializar config.json:", e);
  process.exit(1);
}

const PORT = CONFIG.app?.puerto || 3001;

// Middlewares
app.use(cors());
app.use(express.json());

// Variable global para la base de datos
let db: any;

const dbPath = path.join(
  rutaSegura,
  CONFIG.app?.nombreBD || "stock-app.sqlite",
);

// ============================================================
// INICIALIZACIÓN DE BASE DE DATOS
// ============================================================
async function inicializarDB() {
  try {
    db = await open({
      filename: dbPath,
      driver: sqlite3.Database,
    });

    console.log("✅ Base de datos SQLite conectada.");

    await db.exec(`
      CREATE TABLE IF NOT EXISTS Productos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo TEXT UNIQUE,
        categoria TEXT,
        material TEXT,
        medida TEXT,
        nombre TEXT,
        precio REAL,
        stock_real INTEGER,
        stock_disponible INTEGER
      );

      CREATE TABLE IF NOT EXISTS Vendedores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nombre TEXT NOT NULL,
        telefono TEXT
      );

      CREATE TABLE IF NOT EXISTS Remitos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vendedor_id INTEGER,
        fecha_salida TEXT NOT NULL,
        estado TEXT DEFAULT 'Pendiente',
        FOREIGN KEY(vendedor_id) REFERENCES Vendedores(id)
      );

      CREATE TABLE IF NOT EXISTS Remitos_Items (
        remito_id INTEGER,
        producto_id INTEGER,
        cantidad_entregada INTEGER DEFAULT 0,
        cantidad_devuelta INTEGER DEFAULT 0,
        cantidad_vendida INTEGER DEFAULT 0,
        PRIMARY KEY (remito_id, producto_id),
        FOREIGN KEY(remito_id) REFERENCES Remitos(id),
        FOREIGN KEY(producto_id) REFERENCES Productos(id)
      );

      CREATE TABLE IF NOT EXISTS Pagos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        remito_id INTEGER,
        monto REAL NOT NULL,
        fecha TEXT NOT NULL,
        FOREIGN KEY(remito_id) REFERENCES Remitos(id)
      );

      CREATE TABLE IF NOT EXISTS Devoluciones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vendedor_id INTEGER NOT NULL,
        fecha TEXT NOT NULL,
        observacion TEXT,
        estado TEXT DEFAULT 'Activa',
        fecha_anulacion TEXT,
        FOREIGN KEY(vendedor_id) REFERENCES Vendedores(id)
      );

      CREATE TABLE IF NOT EXISTS DevolucionItems (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        devolucion_id INTEGER NOT NULL,
        remito_id INTEGER NOT NULL,
        producto_id INTEGER NOT NULL,
        cantidad INTEGER NOT NULL,
        FOREIGN KEY(devolucion_id) REFERENCES Devoluciones(id),
        FOREIGN KEY(remito_id) REFERENCES Remitos(id),
        FOREIGN KEY(producto_id) REFERENCES Productos(id)
      );
    `);

    // Migraciones seguras (ignoran error si la columna ya existe)
    const migraciones = [
      `ALTER TABLE Productos ADD COLUMN medida TEXT;`,
      `ALTER TABLE Remitos ADD COLUMN comision REAL DEFAULT 0;`,
      `ALTER TABLE Remitos_Items ADD COLUMN precio REAL DEFAULT 0;`, // <-- NUEVA
      `ALTER TABLE Remitos ADD COLUMN total_rendir REAL DEFAULT 0;`, // <-- NUEVA
      `ALTER TABLE Remitos ADD COLUMN abonado REAL DEFAULT 0;`, // <-- NUEVA
      // Cuenta corriente por vendedora
      `ALTER TABLE Remitos ADD COLUMN fecha_liquidacion TEXT;`, // NULL = liquidado antes de la cuenta corriente (o pendiente)
      `ALTER TABLE Pagos ADD COLUMN vendedor_id INTEGER;`,
      `ALTER TABLE Pagos ADD COLUMN estado TEXT DEFAULT 'Activa';`,
      `ALTER TABLE Pagos ADD COLUMN fecha_anulacion TEXT;`,
      `ALTER TABLE Pagos ADD COLUMN observacion TEXT;`,
    ];
    for (const m of migraciones) {
      try {
        await db.exec(m);
      } catch (_) {}
    }

    console.log("📦 Tablas sincronizadas correctamente.");
  } catch (error) {
    console.error("❌ Error al conectar con la base de datos:", error);
  }
}
inicializarDB();

// ============================================================
// RUTA DE CONFIGURACIÓN — El frontend la consume al arrancar
// ============================================================
app.get("/api/config", (req, res) => {
  res.json(CONFIG);
});

// Guardar nueva configuración desde el frontend
app.post("/api/config", (req, res) => {
  try {
    const nuevaConfig = req.body;
    // Sobrescribimos el archivo físico
    fs.writeFileSync(
      rutaConfigDinamica,
      JSON.stringify(nuevaConfig, null, 2),
      "utf-8",
    );
    // Actualizamos la variable en memoria del servidor
    CONFIG = nuevaConfig;
    res.json({ mensaje: "Configuración actualizada correctamente" });
  } catch (error) {
    console.error("Error al guardar config:", error);
    res.status(500).json({ error: "Error al guardar la configuración" });
  }
});

app.get("/api/status", (req, res) => {
  res.json({
    mensaje: "Servidor funcionando correctamente.",
    negocio: CONFIG.negocio?.nombre,
  });
});

// ============================================================
// CUENTA CORRIENTE POR VENDEDORA
// ============================================================
// Entran solo los remitos liquidados desde que existe la cuenta corriente
// (fecha_liquidacion NOT NULL). Los pagos a cuenta (remito_id NULL) no se
// guardan aplicados: se reparten al vuelo del remito liquidado primero al
// último, así reabrir / anular / liquidar se reacomoda solo.
// Todo se calcula en centavos enteros para no arrastrar decimales de la comisión.

const aCentavos = (n: any) => Math.round((Number(n) || 0) * 100);
const aPesos = (c: number) => c / 100;

interface RemitoCuenta {
  id: number;
  vendedor_id: number;
  fecha_salida: string;
  fecha_liquidacion: string;
  comision: number;
  total: number; // total a rendir
  pagado_directo: number; // pagos cargados al remito (caso raro: remito viejo reabierto y vuelto a liquidar)
  aplicado: number; // lo que cubren los pagos a cuenta
  cubierto: number; // directo + aplicado (tope: total)
  pendiente: number; // lo que falta
}

interface Cuenta {
  remitos: RemitoCuenta[];
  total_liquidado: number;
  total_pagos_cuenta: number;
  total_pagado_directo: number;
  saldo: number; // > 0 debe, < 0 a favor
}

async function calcularCuentas(vendedorId?: number): Promise<Map<number, Cuenta>> {
  const filtroR = vendedorId ? "AND r.vendedor_id = ?" : "";
  const filtroP = vendedorId ? "AND vendedor_id = ?" : "";
  const params = vendedorId ? [vendedorId] : [];

  const remitos = await db.all(
    `SELECT r.id, r.vendedor_id, r.fecha_salida, r.fecha_liquidacion, r.comision, r.total_rendir,
            (SELECT COALESCE(SUM(p.monto), 0) FROM Pagos p
              WHERE p.remito_id = r.id AND COALESCE(p.estado, 'Activa') = 'Activa') as pagado_directo
     FROM Remitos r
     WHERE r.estado = 'Cerrado' AND r.fecha_liquidacion IS NOT NULL ${filtroR}
     ORDER BY r.fecha_liquidacion ASC, r.id ASC`,
    params,
  );
  const pagos = await db.all(
    `SELECT vendedor_id, COALESCE(SUM(monto), 0) as total
     FROM Pagos
     WHERE remito_id IS NULL AND vendedor_id IS NOT NULL AND COALESCE(estado, 'Activa') = 'Activa' ${filtroP}
     GROUP BY vendedor_id`,
    params,
  );

  const ids = new Set<number>([
    ...remitos.map((r: any) => r.vendedor_id),
    ...pagos.map((p: any) => p.vendedor_id),
  ]);
  if (vendedorId) ids.add(vendedorId);

  const cuentas = new Map<number, Cuenta>();
  for (const vid of ids) {
    const propios = remitos.filter((r: any) => r.vendedor_id === vid);
    const pagosCuenta = aCentavos(pagos.find((p: any) => p.vendedor_id === vid)?.total);

    // Si algún remito tiene más pago directo que total, el excedente también es plata a favor
    let bolsa = pagosCuenta;
    for (const r of propios) bolsa += Math.max(0, aCentavos(r.pagado_directo) - aCentavos(r.total_rendir));

    let liquidado = 0;
    let directo = 0;
    let pendienteTotal = 0;
    const lista: RemitoCuenta[] = [];
    for (const r of propios) {
      const total = aCentavos(r.total_rendir);
      const dir = aCentavos(r.pagado_directo);
      const aCubrir = Math.max(0, total - dir);
      const aplicado = Math.min(bolsa, aCubrir);
      bolsa -= aplicado;
      const pendiente = aCubrir - aplicado;
      liquidado += total;
      directo += dir;
      pendienteTotal += pendiente;
      lista.push({
        id: r.id,
        vendedor_id: r.vendedor_id,
        fecha_salida: r.fecha_salida,
        fecha_liquidacion: r.fecha_liquidacion,
        comision: r.comision,
        total: aPesos(total),
        pagado_directo: aPesos(dir),
        aplicado: aPesos(aplicado),
        cubierto: aPesos(total - pendiente),
        pendiente: aPesos(pendiente),
      });
    }

    cuentas.set(vid, {
      remitos: lista,
      total_liquidado: aPesos(liquidado),
      total_pagos_cuenta: aPesos(pagosCuenta),
      total_pagado_directo: aPesos(directo),
      saldo: aPesos(pendienteTotal - bolsa), // lo que sobra en la bolsa es saldo a favor
    });
  }
  return cuentas;
}

// ============================================================
// RUTAS DE PRODUCTOS
// ============================================================

app.get("/api/productos", async (req, res) => {
  try {
    const productos: Product[] = await db.all("SELECT * FROM Productos");

    // Buscamos quién tiene qué cosa en remitos pendientes
    const distribuciones = await db.all(`
      SELECT ri.producto_id, (ri.cantidad_entregada - ri.cantidad_vendida - ri.cantidad_devuelta) as cantidad,
             v.nombre as vendedor, r.id as remito_id
      FROM Remitos_Items ri
      JOIN Remitos r ON ri.remito_id = r.id
      JOIN Vendedores v ON r.vendedor_id = v.id
      WHERE r.estado = 'Pendiente' AND (ri.cantidad_entregada - ri.cantidad_vendida - ri.cantidad_devuelta) > 0
      ORDER BY v.nombre, r.id
    `);

    // Lo agrupamos por producto
    const distMap: any = {};
    for (const d of distribuciones) {
      if (!distMap[d.producto_id]) distMap[d.producto_id] = [];
      distMap[d.producto_id].push({
        vendedor: d.vendedor,
        cantidad: d.cantidad,
        remito_id: d.remito_id, // para saber en qué remito está, no solo quién lo tiene
      });
    }

    // Se lo metemos al producto final
    const response = productos.map((p) => ({
      ...p,
      distribucion: distMap[p.id] || [],
    }));

    res.json(response);
  } catch (error) {
    res.status(500).json({ error: "Error al obtener los productos" });
  }
});

app.post("/api/productos", async (req, res) => {
  const categoria = req.body.categoria || "";
  const material = req.body.material || "";
  const medida = req.body.medida || "";
  const nombre = req.body.nombre || "";
  const precio = req.body.precio || 0;
  const stock_real = req.body.stock_real || 0;

  // Buscamos el prefijo en la config
  const cats: { nombre: string; prefijo: string }[] =
    CONFIG.inventario?.categorias || [];
  const catConfig = cats.find((c) => c.nombre === categoria);
  const prefijo = catConfig?.prefijo || "OT";

  try {
    const row = await db.get(
      `SELECT codigo FROM Productos WHERE codigo LIKE ? ORDER BY CAST(SUBSTR(codigo, ${prefijo.length + 1}) AS INTEGER) DESC LIMIT 1`,
      [`${prefijo}%`],
    );

    let nuevoNumero = 1;
    if (row?.codigo) {
      const n = parseInt(row.codigo.substring(prefijo.length));
      if (!isNaN(n)) nuevoNumero = n + 1;
    }

    const codigoGenerado = `${prefijo}${nuevoNumero.toString().padStart(2, "0")}`;

    const result = await db.run(
      `INSERT INTO Productos (codigo, categoria, material, medida, nombre, precio, stock_real, stock_disponible)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        codigoGenerado,
        categoria,
        material,
        medida,
        nombre,
        precio,
        stock_real,
        stock_real,
      ],
    );

    res.json({
      id: result.lastID,
      codigo: codigoGenerado,
      mensaje: "Producto creado",
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al crear el producto" });
  }
});

app.post("/api/productos/masivo", async (req, res) => {
  const { productos } = req.body;
  if (!productos || !Array.isArray(productos) || productos.length === 0) {
    return res
      .status(400)
      .json({ error: "No se recibieron productos válidos." });
  }

  const cats: { nombre: string; prefijo: string }[] =
    CONFIG.inventario?.categorias || [];

  try {
    await db.run("BEGIN TRANSACTION");
    let creados = 0;

    for (const prod of productos) {
      const categoria = prod.categoria || "";
      const catConfig = cats.find((c) => c.nombre === categoria);
      const prefijo = catConfig?.prefijo || "OT";

      const row = await db.get(
        `SELECT codigo FROM Productos WHERE codigo LIKE ? ORDER BY CAST(SUBSTR(codigo, ${prefijo.length + 1}) AS INTEGER) DESC LIMIT 1`,
        [`${prefijo}%`],
      );

      let nuevoNumero = 1;
      if (row?.codigo) {
        const n = parseInt(row.codigo.substring(prefijo.length));
        if (!isNaN(n)) nuevoNumero = n + 1;
      }

      const codigoGenerado = `${prefijo}${nuevoNumero.toString().padStart(2, "0")}`;
      const stock = Number(prod.stock) || 0;

      await db.run(
        `INSERT INTO Productos (codigo, categoria, material, medida, nombre, precio, stock_real, stock_disponible)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          codigoGenerado,
          categoria,
          prod.material || "",
          prod.medida || "",
          prod.nombre || "",
          Number(prod.precio) || 0,
          stock,
          stock,
        ],
      );
      creados++;
    }

    await db.run("COMMIT");
    res.json({
      mensaje: `Se importaron ${creados} productos exitosamente al inventario.`,
    });
  } catch (error) {
    await db.run("ROLLBACK");
    console.error(error);
    res
      .status(500)
      .json({ error: "Error al importar los productos masivamente." });
  }
});

app.put("/api/productos/aumento-masivo", async (req, res) => {
  const { ids, porcentaje } = req.body;
  if (!ids || ids.length === 0 || !porcentaje) {
    return res
      .status(400)
      .json({ error: "Faltan datos para el aumento masivo" });
  }
  try {
    const multiplicador = 1 + porcentaje / 100;
    const placeholders = ids.map(() => "?").join(",");
    await db.run(
      `UPDATE Productos SET precio = ROUND(precio * ?, 2) WHERE id IN (${placeholders})`,
      [multiplicador, ...ids],
    );
    res.json({ mensaje: "Precios actualizados correctamente" });
  } catch (error) {
    res.status(500).json({ error: "Error al aplicar el aumento masivo" });
  }
});

app.put("/api/productos/:id", async (req, res) => {
  const { codigo, categoria, material, medida, nombre, precio, stock_real } =
    req.body;
  const productoId = req.params.id;

  try {
    const productoViejo = await db.get(
      `SELECT stock_real, stock_disponible FROM Productos WHERE id = ?`,
      [productoId],
    );
    if (!productoViejo)
      return res.status(404).json({ error: "Producto no encontrado" });

    const diferencia = stock_real - productoViejo.stock_real;
    const nuevoStockDisponible = productoViejo.stock_disponible + diferencia;

    if (nuevoStockDisponible < 0) {
      return res.status(400).json({
        error:
          "No podés reducir tanto el stock. Hay unidades de este producto en remitos activos.",
      });
    }

    await db.run(
      `UPDATE Productos SET codigo=?, categoria=?, material=?, medida=?, nombre=?, precio=?, stock_real=?, stock_disponible=? WHERE id=?`,
      [
        codigo,
        categoria,
        material,
        medida,
        nombre,
        precio,
        stock_real,
        nuevoStockDisponible,
        productoId,
      ],
    );
    res.json({ mensaje: "Producto actualizado correctamente" });
  } catch (error: any) {
    if (error.code === "SQLITE_CONSTRAINT") {
      res
        .status(400)
        .json({ error: "El código ingresado ya pertenece a otro producto." });
    } else {
      res.status(500).json({ error: "Error al actualizar el producto" });
    }
  }
});

app.delete("/api/productos/:id", async (req, res) => {
  try {
    await db.run(`DELETE FROM Productos WHERE id = ?`, [req.params.id]);
    res.json({ mensaje: "Producto eliminado correctamente" });
  } catch (error: any) {
    res.status(500).json({
      error: "No se puede eliminar. El producto ya está incluido en un remito.",
    });
  }
});

// ============================================================
// RUTAS DE VENDEDORES
// ============================================================

app.get("/api/vendedores", async (req, res) => {
  try {
    const vendedores = await db.all("SELECT * FROM Vendedores");
    res.json(vendedores);
  } catch (error) {
    res.status(500).json({ error: "Error al obtener los vendedores" });
  }
});

app.post("/api/vendedores", async (req, res) => {
  const { nombre, telefono } = req.body;
  if (!nombre)
    return res.status(400).json({ error: "El nombre es obligatorio" });
  try {
    const result = await db.run(
      `INSERT INTO Vendedores (nombre, telefono) VALUES (?, ?)`,
      [nombre, telefono || ""],
    );
    res
      .status(201)
      .json({ mensaje: "Vendedor creado exitosamente", id: result.lastID });
  } catch (error) {
    res.status(500).json({ error: "Error interno al crear el vendedor" });
  }
});

app.put("/api/vendedores/:id", async (req, res) => {
  const { nombre, telefono } = req.body;
  try {
    await db.run(`UPDATE Vendedores SET nombre=?, telefono=? WHERE id=?`, [
      nombre,
      telefono,
      req.params.id,
    ]);
    res.json({ mensaje: "Vendedor actualizado correctamente" });
  } catch (error) {
    res.status(500).json({ error: "Error al actualizar el vendedor" });
  }
});

app.delete("/api/vendedores/:id", async (req, res) => {
  try {
    await db.run(`DELETE FROM Vendedores WHERE id = ?`, [req.params.id]);
    res.json({ mensaje: "Vendedor eliminado correctamente" });
  } catch (error: any) {
    res.status(500).json({
      error: "No se puede eliminar. El vendedor ya tiene remitos asociados.",
    });
  }
});

// ============================================================
// LIQUIDACIÓN POR VENDEDORA (varios remitos, por código)
// ============================================================

// Trae los remitos PENDIENTES de una vendedora con lo que tiene afuera
app.get("/api/vendedores/:id/pendientes", async (req, res) => {
  try {
    const filas = await db.all(
      `SELECT r.id as remito_id, r.fecha_salida,
              ri.producto_id, p.codigo, p.nombre, p.categoria,
              CASE WHEN ri.precio > 0 THEN ri.precio ELSE p.precio END as precio,
              (ri.cantidad_entregada - ri.cantidad_vendida - ri.cantidad_devuelta) as pendiente
       FROM Remitos r
       JOIN Remitos_Items ri ON ri.remito_id = r.id
       JOIN Productos p ON p.id = ri.producto_id
       WHERE r.vendedor_id = ? AND r.estado = 'Pendiente'
       ORDER BY r.fecha_salida ASC, r.id ASC, p.codigo ASC`,
      [req.params.id],
    );

    const mapa: any = {};
    for (const f of filas) {
      if (!mapa[f.remito_id]) {
        mapa[f.remito_id] = { remito_id: f.remito_id, fecha_salida: f.fecha_salida, items: [] };
      }
      if (f.pendiente > 0) {
        mapa[f.remito_id].items.push({
          producto_id: f.producto_id,
          codigo: f.codigo,
          nombre: f.nombre,
          categoria: f.categoria,
          precio: f.precio,
          pendiente: f.pendiente,
        });
      }
    }
    res.json(Object.values(mapa));
  } catch (error) {
    res.status(500).json({ error: "Error al obtener remitos pendientes." });
  }
});

// Cierra los ítems de un remito Pendiente. devMap = lo que devuelve AHORA (sobre lo pendiente).
// cantidad_devuelta ya trae las devoluciones parciales activas; se suman, y al stock solo va lo nuevo.
async function cerrarItemsRemito(remitoId: number, devMap: Record<number, number>, comision: number) {
  const itemsDb = await db.all(
    `SELECT ri.producto_id, ri.cantidad_entregada, ri.cantidad_devuelta as devuelta_previa,
            CASE WHEN ri.precio > 0 THEN ri.precio ELSE p.precio END as precio
     FROM Remitos_Items ri JOIN Productos p ON p.id = ri.producto_id
     WHERE ri.remito_id = ?`,
    [remitoId],
  );

  let total = 0;
  for (const it of itemsDb) {
    const previa = it.devuelta_previa || 0;
    const maxNueva = it.cantidad_entregada - previa;
    let devNueva = Number(devMap[it.producto_id]) || 0;
    if (devNueva < 0) devNueva = 0;
    if (devNueva > maxNueva) devNueva = maxNueva;
    const devTotal = previa + devNueva;
    const vendida = it.cantidad_entregada - devTotal;

    await db.run(
      `UPDATE Remitos_Items SET cantidad_devuelta=?, cantidad_vendida=? WHERE remito_id=? AND producto_id=?`,
      [devTotal, vendida, remitoId, it.producto_id],
    );
    await db.run(
      `UPDATE Productos SET stock_disponible = stock_disponible + ?, stock_real = stock_real - ? WHERE id = ?`,
      [devNueva, vendida, it.producto_id],
    );
    if (vendida > 0) total += (it.precio - it.precio * (comision / 100)) * vendida;
  }
  return total;
}

// Liquida (cierra) varios remitos de la vendedora en una sola transacción
app.post("/api/vendedores/:id/liquidar", async (req, res) => {
  const vendedorId = Number(req.params.id);
  const { comision, remitos } = req.body;

  if (!remitos || !Array.isArray(remitos) || remitos.length === 0) {
    return res
      .status(400)
      .json({ error: "No se seleccionaron remitos para liquidar." });
  }

  try {
    await db.run("BEGIN TRANSACTION");
    let totalRendirGlobal = 0;
    const fechaLiquidacion = new Date().toISOString(); // misma para todo el lote; desempata el id

    for (const remito of remitos) {
      const cab = await db.get(
        `SELECT id, estado, vendedor_id FROM Remitos WHERE id = ?`,
        [remito.remito_id],
      );
      if (!cab || cab.vendedor_id !== vendedorId) {
        throw new Error(
          `El remito ${remito.remito_id} no pertenece a esta vendedora.`,
        );
      }
      if (cab.estado !== "Pendiente") {
        throw new Error(`El remito ${remito.remito_id} ya está cerrado.`);
      }

      // Lo que el front dice que se devolvió de cada producto
      const devMap: any = {};
      for (const it of remito.items || []) {
        devMap[it.producto_id] = Number(it.cantidad_devuelta) || 0;
      }

      const totalRendirRemito = await cerrarItemsRemito(remito.remito_id, devMap, comision || 0);

      await db.run(
        `UPDATE Remitos SET estado='Cerrado', comision=?, total_rendir=?, fecha_liquidacion=?,
         abonado=(SELECT COALESCE(SUM(monto),0) FROM Pagos WHERE remito_id=Remitos.id)
         WHERE id=?`,
        [comision || 0, totalRendirRemito, fechaLiquidacion, remito.remito_id],
      );
      totalRendirGlobal += totalRendirRemito;
    }

    await db.run("COMMIT");
    res.json({
      mensaje: "Liquidación realizada correctamente.",
      total_rendir: totalRendirGlobal,
    });
  } catch (error: any) {
    await db.run("ROLLBACK");
    console.error(error);
    res
      .status(500)
      .json({ error: error.message || "Error al liquidar la vendedora." });
  }
});

// ============================================================
// CUENTA CORRIENTE: resumen, pagos a cuenta y anulación
// ============================================================

app.get("/api/vendedores/:id/cuenta", async (req, res) => {
  const vendedorId = Number(req.params.id);
  try {
    const vend = await db.get(`SELECT id, nombre, telefono FROM Vendedores WHERE id = ?`, [vendedorId]);
    if (!vend) return res.status(404).json({ error: "Vendedora no encontrada." });

    const cuenta = (await calcularCuentas(vendedorId)).get(vendedorId)!;
    const pagos = await db.all(
      `SELECT id, monto, fecha, observacion, COALESCE(estado, 'Activa') as estado, fecha_anulacion
       FROM Pagos WHERE vendedor_id = ? AND remito_id IS NULL
       ORDER BY fecha DESC, id DESC`,
      [vendedorId],
    );
    // Remitos liquidados antes de la cuenta corriente que todavía deben (se cobran con "Cobrar")
    const anteriores = await db.all(
      `SELECT r.id, r.fecha_salida, r.total_rendir,
              (SELECT COALESCE(SUM(p.monto), 0) FROM Pagos p WHERE p.remito_id = r.id) as abonado
       FROM Remitos r
       WHERE r.vendedor_id = ? AND r.estado = 'Cerrado' AND r.fecha_liquidacion IS NULL
       ORDER BY r.id ASC`,
      [vendedorId],
    );
    const deudaAnterior = anteriores
      .map((r: any) => ({ id: r.id, fecha_salida: r.fecha_salida, debe: aPesos(aCentavos(r.total_rendir) - aCentavos(r.abonado)) }))
      .filter((r: any) => r.debe > 0);
    const sinLiquidar = await db.all(
      `SELECT id, fecha_salida FROM Remitos WHERE vendedor_id = ? AND estado = 'Pendiente' ORDER BY id ASC`,
      [vendedorId],
    );

    res.json({
      vendedor: vend,
      ...cuenta,
      pagos,
      deuda_anterior: deudaAnterior,
      sin_liquidar: sinLiquidar,
      generado: new Date().toISOString(),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al obtener la cuenta corriente." });
  }
});

app.post("/api/vendedores/:id/pagos", async (req, res) => {
  const vendedorId = Number(req.params.id);
  const monto = aPesos(aCentavos(req.body?.monto));
  const observacion = String(req.body?.observacion || "").trim();
  if (!Number.isFinite(monto) || monto <= 0) return res.status(400).json({ error: "Monto inválido." });

  try {
    const vend = await db.get(`SELECT id FROM Vendedores WHERE id = ?`, [vendedorId]);
    if (!vend) return res.status(404).json({ error: "Vendedora no encontrada." });

    const result = await db.run(
      `INSERT INTO Pagos (remito_id, vendedor_id, monto, fecha, estado, observacion) VALUES (NULL, ?, ?, ?, 'Activa', ?)`,
      [vendedorId, monto, new Date().toISOString(), observacion],
    );
    const cuenta = (await calcularCuentas(vendedorId)).get(vendedorId)!;
    res.status(201).json({ mensaje: "Pago registrado.", id: result.lastID, saldo: cuenta.saldo });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al registrar el pago." });
  }
});

app.put("/api/pagos/:id/anular", async (req, res) => {
  try {
    const pago = await db.get(
      `SELECT id, remito_id, vendedor_id, COALESCE(estado, 'Activa') as estado FROM Pagos WHERE id = ?`,
      [req.params.id],
    );
    if (!pago) return res.status(404).json({ error: "Pago no encontrado." });
    if (pago.remito_id !== null || pago.vendedor_id === null) {
      return res.status(400).json({ error: "Solo se pueden anular pagos de cuenta corriente." });
    }
    if (pago.estado !== "Activa") return res.status(400).json({ error: "El pago ya está anulado." });

    await db.run(`UPDATE Pagos SET estado = 'Anulada', fecha_anulacion = ? WHERE id = ?`, [
      new Date().toISOString(),
      pago.id,
    ]);
    const cuenta = (await calcularCuentas(pago.vendedor_id)).get(pago.vendedor_id)!;
    res.json({ mensaje: "Pago anulado.", saldo: cuenta.saldo });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al anular el pago." });
  }
});

// ============================================================
// DEVOLUCIONES PARCIALES (sin liquidar)
// ============================================================

// Reparte cantidades por producto entre los remitos Pendientes de la vendedora,
// viejo primero. Debe llamarse DENTRO de una transacción.
async function repartirFIFO(
  vendedorId: number,
  items: { producto_id: number; cantidad: number }[],
) {
  // Unificamos por producto por si vino repetido
  const pedido = new Map<number, number>();
  for (const it of items) {
    const cant = Math.floor(Number(it.cantidad) || 0);
    if (cant <= 0) continue;
    const pid = Number(it.producto_id);
    pedido.set(pid, (pedido.get(pid) || 0) + cant);
  }
  if (pedido.size === 0) throw new ErrorValidacion("No hay cantidades válidas para devolver.");

  const slots = await db.all(
    `SELECT r.id as remito_id, ri.producto_id, p.codigo,
            (ri.cantidad_entregada - ri.cantidad_vendida - ri.cantidad_devuelta) as pendiente
     FROM Remitos r
     JOIN Remitos_Items ri ON ri.remito_id = r.id
     JOIN Productos p ON p.id = ri.producto_id
     WHERE r.vendedor_id = ? AND r.estado = 'Pendiente'
       AND (ri.cantidad_entregada - ri.cantidad_vendida - ri.cantidad_devuelta) > 0
     ORDER BY r.fecha_salida ASC, r.id ASC`,
    [vendedorId],
  );

  const asignaciones: { remito_id: number; producto_id: number; cantidad: number }[] = [];
  for (const [productoId, cantidad] of pedido) {
    const propios = slots.filter((s: any) => s.producto_id === productoId);
    const total = propios.reduce((acc: number, s: any) => acc + s.pendiente, 0);
    if (cantidad > total) {
      const cod = propios[0]?.codigo || `ID ${productoId}`;
      throw new ErrorValidacion(
        `De ${cod} la vendedora tiene ${total} en calle y se quieren devolver ${cantidad}.`,
      );
    }
    let restante = cantidad;
    for (const s of propios) {
      if (restante <= 0) break;
      const asignar = Math.min(s.pendiente, restante);
      asignaciones.push({ remito_id: s.remito_id, producto_id: productoId, cantidad: asignar });
      restante -= asignar;
    }
  }
  return asignaciones;
}

class ErrorValidacion extends Error {}

// Registrar devolución parcial
app.post("/api/vendedores/:id/devoluciones", async (req, res) => {
  const vendedorId = Number(req.params.id);
  const { items, observacion } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "No se cargaron productos para devolver." });
  }

  try {
    await db.run("BEGIN TRANSACTION");
    const asignaciones = await repartirFIFO(vendedorId, items);

    const result = await db.run(
      `INSERT INTO Devoluciones (vendedor_id, fecha, observacion, estado) VALUES (?, ?, ?, 'Activa')`,
      [vendedorId, new Date().toISOString(), observacion || ""],
    );
    const devolucionId = result.lastID;

    for (const a of asignaciones) {
      await db.run(
        `INSERT INTO DevolucionItems (devolucion_id, remito_id, producto_id, cantidad) VALUES (?, ?, ?, ?)`,
        [devolucionId, a.remito_id, a.producto_id, a.cantidad],
      );
      await db.run(
        `UPDATE Remitos_Items SET cantidad_devuelta = cantidad_devuelta + ? WHERE remito_id = ? AND producto_id = ?`,
        [a.cantidad, a.remito_id, a.producto_id],
      );
      await db.run(
        `UPDATE Productos SET stock_disponible = stock_disponible + ? WHERE id = ?`,
        [a.cantidad, a.producto_id],
      );
    }

    await db.run("COMMIT");
    res.status(201).json({ mensaje: "Devolución registrada.", devolucion_id: devolucionId, asignaciones });
  } catch (error: any) {
    await db.run("ROLLBACK");
    const esValidacion = error instanceof ErrorValidacion;
    if (!esValidacion) console.error(error);
    res.status(esValidacion ? 400 : 500).json({ error: error.message || "Error al registrar la devolución." });
  }
});

// Listar devoluciones de una vendedora (con ítems)
app.get("/api/vendedores/:id/devoluciones", async (req, res) => {
  try {
    const devs = await db.all(
      `SELECT * FROM Devoluciones WHERE vendedor_id = ? ORDER BY fecha DESC`,
      [req.params.id],
    );
    const items = await db.all(
      `SELECT di.devolucion_id, di.remito_id, di.producto_id, di.cantidad, p.codigo, p.nombre
       FROM DevolucionItems di
       JOIN Devoluciones d ON d.id = di.devolucion_id
       JOIN Productos p ON p.id = di.producto_id
       WHERE d.vendedor_id = ?
       ORDER BY di.remito_id ASC, p.codigo ASC`,
      [req.params.id],
    );
    res.json(devs.map((d: any) => ({ ...d, items: items.filter((i: any) => i.devolucion_id === d.id) })));
  } catch (error) {
    res.status(500).json({ error: "Error al obtener las devoluciones." });
  }
});

// Historial de devoluciones parciales de un remito
app.get("/api/remitos/:id/devoluciones", async (req, res) => {
  try {
    const filas = await db.all(
      `SELECT d.id as devolucion_id, d.fecha, d.estado, d.observacion,
              di.producto_id, di.cantidad, p.codigo, p.nombre
       FROM DevolucionItems di
       JOIN Devoluciones d ON d.id = di.devolucion_id
       JOIN Productos p ON p.id = di.producto_id
       WHERE di.remito_id = ?
       ORDER BY d.fecha DESC, p.codigo ASC`,
      [req.params.id],
    );
    res.json(filas);
  } catch (error) {
    res.status(500).json({ error: "Error al obtener el historial de devoluciones." });
  }
});

// Anular devolución (revierte stock, queda visible como Anulada)
app.put("/api/devoluciones/:id/anular", async (req, res) => {
  const devolucionId = req.params.id;
  try {
    const dev = await db.get(`SELECT id, estado FROM Devoluciones WHERE id = ?`, [devolucionId]);
    if (!dev) return res.status(404).json({ error: "Devolución no encontrada." });
    if (dev.estado !== "Activa") return res.status(400).json({ error: "La devolución ya está anulada." });

    const items = await db.all(
      `SELECT di.remito_id, di.producto_id, di.cantidad, r.estado as estado_remito
       FROM DevolucionItems di JOIN Remitos r ON r.id = di.remito_id
       WHERE di.devolucion_id = ?`,
      [devolucionId],
    );

    const cerrados = [...new Set(items.filter((i: any) => i.estado_remito !== "Pendiente").map((i: any) => i.remito_id))];
    if (cerrados.length > 0) {
      return res.status(400).json({
        error: `No se puede anular: el/los remito(s) #${cerrados.join(", #")} ya se liquidaron. Reabrilos primero.`,
      });
    }

    // Que el stock alcance (la pieza pudo haber salido de nuevo en otro remito)
    const porProducto = new Map<number, number>();
    for (const i of items) porProducto.set(i.producto_id, (porProducto.get(i.producto_id) || 0) + i.cantidad);
    for (const [pid, cant] of porProducto) {
      const p = await db.get(`SELECT codigo, stock_disponible FROM Productos WHERE id = ?`, [pid]);
      if (!p || p.stock_disponible < cant) {
        return res.status(400).json({
          error: `No se puede anular: de ${p?.codigo} hay ${p?.stock_disponible ?? 0} disponibles y habría que descontar ${cant} (ya salió en otro remito).`,
        });
      }
    }

    await db.run("BEGIN TRANSACTION");
    for (const i of items) {
      await db.run(
        `UPDATE Remitos_Items SET cantidad_devuelta = cantidad_devuelta - ? WHERE remito_id = ? AND producto_id = ?`,
        [i.cantidad, i.remito_id, i.producto_id],
      );
      await db.run(`UPDATE Productos SET stock_disponible = stock_disponible - ? WHERE id = ?`, [i.cantidad, i.producto_id]);
    }
    await db.run(`UPDATE Devoluciones SET estado = 'Anulada', fecha_anulacion = ? WHERE id = ?`, [
      new Date().toISOString(),
      devolucionId,
    ]);
    await db.run("COMMIT");
    res.json({ mensaje: "Devolución anulada y stock revertido." });
  } catch (error: any) {
    await db.run("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ error: error.message || "Error al anular la devolución." });
  }
});

// ============================================================
// RUTAS DE REMITOS
// ============================================================

app.post("/api/remitos", async (req, res) => {
  const { vendedor_id, items } = req.body;
  if (!vendedor_id || !items || items.length === 0) {
    return res
      .status(400)
      .json({ error: "Faltan datos para crear el remito." });
  }
  try {
    await db.run("BEGIN TRANSACTION");
    const resultRemito = await db.run(
      `INSERT INTO Remitos (vendedor_id, fecha_salida) VALUES (?, date('now'))`,
      [vendedor_id],
    );
    const remitoId = resultRemito.lastID;
    for (const item of items) {
      await db.run(
        `INSERT INTO Remitos_Items (remito_id, producto_id, cantidad_entregada, precio) VALUES (?, ?, ?, ?)`,
        [remitoId, item.producto_id, item.cantidad, item.precio],
      );
      await db.run(
        `UPDATE Productos SET stock_disponible = stock_disponible - ? WHERE id = ?`,
        [item.cantidad, item.producto_id],
      );
    }
    await db.run("COMMIT");
    res
      .status(201)
      .json({ mensaje: "Remito generado con éxito", remito_id: remitoId });
  } catch (error) {
    await db.run("ROLLBACK");
    res.status(500).json({ error: "Error interno al generar el remito" });
  }
});

app.get("/api/remitos", async (req, res) => {
  try {
    const remitos = await db.all(`
      SELECT r.id, r.fecha_salida, r.estado, r.vendedor_id, r.comision, r.total_rendir, r.abonado,
             r.fecha_liquidacion, v.nombre as vendedor
      FROM Remitos r
      JOIN Vendedores v ON r.vendedor_id = v.id
    `);
    // Remitos de cuenta corriente: lo cubierto/pendiente sale del reparto de pagos a cuenta
    const cuentas = await calcularCuentas();
    const porRemito = new Map<number, RemitoCuenta>();
    for (const c of cuentas.values()) for (const rc of c.remitos) porRemito.set(rc.id, rc);
    res.json(
      remitos.map((r: any) => {
        const rc = porRemito.get(r.id);
        return rc
          ? { ...r, en_cuenta: true, cubierto: rc.cubierto, pendiente: rc.pendiente }
          : { ...r, en_cuenta: false };
      }),
    );
  } catch (error) {
    res.status(500).json({ error: "Error al obtener los remitos" });
  }
});
app.get("/api/remitos/:id/items", async (req, res) => {
  try {
    const items = await db.all(
      `SELECT ri.producto_id, ri.cantidad_entregada, ri.cantidad_vendida, ri.cantidad_devuelta, 
              CASE WHEN ri.precio > 0 THEN ri.precio ELSE p.precio END as precio,
              p.nombre, p.codigo, p.categoria, p.material
       FROM Remitos_Items ri
       JOIN Productos p ON ri.producto_id = p.id
       WHERE ri.remito_id = ?`,
      [req.params.id],
    );
    res.json(items);
  } catch (error) {
    res.status(500).json({ error: "Error al obtener los items del remito" });
  }
});

app.put("/api/remitos/:id/cerrar", async (req, res) => {
  const remitoId = Number(req.params.id);
  const { items, comision } = req.body;
  try {
    const cab = await db.get(`SELECT estado FROM Remitos WHERE id = ?`, [remitoId]);
    if (!cab) return res.status(404).json({ error: "Remito no encontrado." });
    if (cab.estado !== "Pendiente") return res.status(400).json({ error: "El remito ya está cerrado." });

    const devMap: Record<number, number> = {};
    for (const it of items || []) devMap[it.producto_id] = Number(it.cantidad_devuelta) || 0;

    await db.run("BEGIN TRANSACTION");
    const total = await cerrarItemsRemito(remitoId, devMap, comision || 0);
    await db.run(
      `UPDATE Remitos SET estado='Cerrado', comision=?, total_rendir=?, fecha_liquidacion=?,
       abonado=(SELECT COALESCE(SUM(monto),0) FROM Pagos WHERE remito_id=Remitos.id)
       WHERE id=?`,
      [comision || 0, total, new Date().toISOString(), remitoId],
    );
    await db.run("COMMIT");
    res.json({ mensaje: "Remito cerrado y stock actualizado correctamente", total_rendir: total });
  } catch (error) {
    await db.run("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: "Error al cerrar el remito" });
  }
});

// REGISTRAR PAGO PARCIAL A UN REMITO CERRADO
app.put("/api/remitos/:id/pagar", async (req, res) => {
  const remitoId = req.params.id;
  const { monto } = req.body;

  if (!monto || monto <= 0)
    return res.status(400).json({ error: "Monto inválido" });

  const cab = await db.get(`SELECT estado, fecha_liquidacion FROM Remitos WHERE id = ?`, [remitoId]);
  if (!cab) return res.status(404).json({ error: "Remito no encontrado." });
  if (cab.fecha_liquidacion) {
    return res.status(400).json({
      error: "Este remito se paga por la cuenta corriente de la vendedora. Registrá el pago desde 'Cuenta de...'.",
    });
  }

  try {
    await db.run("BEGIN TRANSACTION");
    // 1. Sumamos al total abonado
    await db.run(`UPDATE Remitos SET abonado = abonado + ? WHERE id=?`, [
      monto,
      remitoId,
    ]);
    // 2. Guardamos el registro histórico del pago con fecha y hora
    await db.run(
      `INSERT INTO Pagos (remito_id, monto, fecha) VALUES (?, ?, ?)`,
      [remitoId, monto, new Date().toISOString()],
    );
    await db.run("COMMIT");

    res.json({ mensaje: "Pago registrado y guardado en el historial" });
  } catch (error) {
    await db.run("ROLLBACK");
    res.status(500).json({ error: "Error al registrar el pago" });
  }
});


// ============================================================
// LIQUIDACIÓN: helpers compartidos por reabrir y editar
// ============================================================

// Devoluciones parciales activas de un remito, por producto
async function parcialesRemito(remitoId: number | string): Promise<Record<number, number>> {
  const filas = await db.all(
    `SELECT di.producto_id, SUM(di.cantidad) as cant
     FROM DevolucionItems di JOIN Devoluciones d ON d.id = di.devolucion_id
     WHERE di.remito_id = ? AND d.estado = 'Activa'
     GROUP BY di.producto_id`,
    [remitoId],
  );
  const mapa: Record<number, number> = {};
  for (const f of filas) mapa[f.producto_id] = f.cant;
  return mapa;
}

// Deshace el movimiento de stock de la liquidación. No toca las devoluciones parciales
// ni la cabecera del remito. Se llama dentro de una transacción ya abierta.
async function deshacerItemsLiquidacion(remitoId: number | string) {
  const items = await db.all(
    `SELECT producto_id, cantidad_devuelta, cantidad_vendida
     FROM Remitos_Items WHERE remito_id = ?`,
    [remitoId],
  );
  const parcialMap = await parcialesRemito(remitoId);
  for (const it of items) {
    const parcial = Math.min(parcialMap[it.producto_id] || 0, it.cantidad_devuelta);
    const devLiquidacion = it.cantidad_devuelta - parcial;
    await db.run(
      `UPDATE Productos SET stock_disponible = stock_disponible - ?, stock_real = stock_real + ? WHERE id = ?`,
      [devLiquidacion, it.cantidad_vendida, it.producto_id],
    );
    await db.run(
      `UPDATE Remitos_Items SET cantidad_devuelta = ?, cantidad_vendida = 0 WHERE remito_id = ? AND producto_id = ?`,
      [parcial, remitoId, it.producto_id],
    );
  }
}

// REABRIR UNA LIQUIDACIÓN YA CERRADA (revierte el movimiento de stock)
app.put("/api/remitos/:id/reabrir", async (req, res) => {
  const remitoId = req.params.id;
  let enTransaccion = false;
  try {
    const cab = await db.get(`SELECT id, estado FROM Remitos WHERE id = ?`, [remitoId]);
    if (!cab) return res.status(404).json({ error: "Remito no encontrado." });
    if (cab.estado !== "Cerrado")
      return res.status(400).json({ error: "El remito no está cerrado." });

    await db.run("BEGIN TRANSACTION");
    enTransaccion = true;

    // Solo se revierte lo de la liquidación; las devoluciones parciales se mantienen
    await deshacerItemsLiquidacion(remitoId);

    // Los pagos NO se borran: quedan en la tabla Pagos y se recuperan al volver a cerrar.
    // Si era de cuenta corriente, lo que tenía aplicado vuelve a la bolsa (se recalcula solo).
    await db.run(
      `UPDATE Remitos SET estado='Pendiente', comision=0, total_rendir=0, fecha_liquidacion=NULL WHERE id=?`,
      [remitoId],
    );

    await db.run("COMMIT");
    res.json({ mensaje: "Remito reabierto correctamente." });
  } catch (error: any) {
    if (enTransaccion) await db.run("ROLLBACK");
    res.status(500).json({ error: error.message || "Error al reabrir el remito." });
  }
});

// DATOS DE UNA LIQUIDACIÓN CERRADA (para precargar el modal de edición)
app.get("/api/remitos/:id/liquidacion", async (req, res) => {
  try {
    const cab = await db.get(
      `SELECT id, estado, comision, total_rendir FROM Remitos WHERE id = ?`,
      [req.params.id],
    );
    if (!cab) return res.status(404).json({ error: "Remito no encontrado." });
    if (cab.estado !== "Cerrado")
      return res.status(400).json({ error: "Este remito no está liquidado." });

    const items = await db.all(
      `SELECT ri.producto_id, ri.cantidad_entregada, ri.cantidad_vendida, ri.cantidad_devuelta,
              CASE WHEN ri.precio > 0 THEN ri.precio ELSE p.precio END as precio,
              p.nombre, p.codigo, p.categoria, p.material
       FROM Remitos_Items ri JOIN Productos p ON ri.producto_id = p.id
       WHERE ri.remito_id = ?`,
      [req.params.id],
    );
    const parcialMap = await parcialesRemito(req.params.id);

    res.json({
      comision: cab.comision,
      total_rendir: cab.total_rendir,
      items: items.map((it: any) => {
        const previa = Math.min(parcialMap[it.producto_id] || 0, it.cantidad_devuelta);
        return { ...it, devuelta_previa: previa, devuelta_liquidacion: it.cantidad_devuelta - previa };
      }),
    });
  } catch (error) {
    res.status(500).json({ error: "Error al obtener la liquidación." });
  }
});

// EDITAR UNA LIQUIDACIÓN CERRADA (deshace y vuelve a liquidar en una sola transacción)
app.put("/api/remitos/:id/editar-liquidacion", async (req, res) => {
  const remitoId = Number(req.params.id);
  const { items, comision } = req.body;
  let enTransaccion = false;
  try {
    const cab = await db.get(`SELECT estado FROM Remitos WHERE id = ?`, [remitoId]);
    if (!cab) return res.status(404).json({ error: "Remito no encontrado." });
    if (cab.estado !== "Cerrado")
      return res.status(400).json({ error: "Este remito no está liquidado." });

    const com = Number(comision);
    if (!(com >= 0 && com <= 100))
      return res.status(400).json({ error: "La comisión tiene que estar entre 0 y 100." });

    const devMap: Record<number, number> = {};
    for (const it of items || []) devMap[it.producto_id] = Number(it.cantidad_devuelta) || 0;

    // Si algo pasa de "devuelto" a "vendido", esa pieza tiene que seguir en el local
    const actuales = await db.all(
      `SELECT ri.producto_id, ri.cantidad_entregada, ri.cantidad_devuelta, p.codigo, p.stock_disponible
       FROM Remitos_Items ri JOIN Productos p ON p.id = ri.producto_id
       WHERE ri.remito_id = ?`,
      [remitoId],
    );
    const parcialMap = await parcialesRemito(remitoId);
    const faltantes: string[] = [];
    for (const it of actuales) {
      const parcial = Math.min(parcialMap[it.producto_id] || 0, it.cantidad_devuelta);
      const devAntes = it.cantidad_devuelta - parcial;
      const devAhora = Math.min(Math.max(devMap[it.producto_id] || 0, 0), it.cantidad_entregada - parcial);
      const delta = devAhora - devAntes;
      if (delta < 0 && it.stock_disponible + delta < 0) {
        faltantes.push(`${it.codigo} (hay ${it.stock_disponible} en el local)`);
      }
    }
    if (faltantes.length > 0) {
      return res.status(400).json({
        error: `No se puede pasar a vendido algo que ya no está en el local: ${faltantes.join(", ")}. Seguramente salió en otro remito.`,
      });
    }

    await db.run("BEGIN TRANSACTION");
    enTransaccion = true;

    await deshacerItemsLiquidacion(remitoId);
    const total = await cerrarItemsRemito(remitoId, devMap, com);

    // Sigue Cerrado y con la misma fecha_liquidacion: no cambia de lugar en la cuenta corriente.
    // Los pagos no se tocan; la cuenta corriente se recalcula sola.
    await db.run(
      `UPDATE Remitos SET comision=?, total_rendir=?,
       abonado=(SELECT COALESCE(SUM(monto),0) FROM Pagos WHERE remito_id=Remitos.id)
       WHERE id=?`,
      [com, total, remitoId],
    );

    await db.run("COMMIT");
    res.json({ mensaje: "Liquidación corregida.", total_rendir: total });
  } catch (error: any) {
    if (enTransaccion) await db.run("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: error.message || "Error al editar la liquidación." });
  }
});

// OBTENER HISTORIAL DE PAGOS DE UN REMITO
app.get("/api/remitos/:id/pagos", async (req, res) => {
  try {
    const pagos = await db.all(
      `SELECT * FROM Pagos WHERE remito_id = ? ORDER BY fecha DESC`,
      [req.params.id],
    );
    res.json(pagos);
  } catch (error) {
    res.status(500).json({ error: "Error al obtener los pagos" });
  }
});

app.put("/api/remitos/:id", async (req, res) => {
  const remitoId = req.params.id;
  const { vendedor_id, items } = req.body;
  if (!items || items.length === 0)
    return res.status(400).json({ error: "El remito no puede estar vacío." });
  
  const conDev = await db.get(
    `SELECT COUNT(*) as n FROM DevolucionItems di JOIN Devoluciones d ON d.id = di.devolucion_id
     WHERE di.remito_id = ? AND d.estado = 'Activa'`,
    [remitoId],
  );
  if (conDev.n > 0) {
    return res.status(400).json({
      error: "El remito tiene devoluciones parciales activas. Anulalas primero para poder editarlo.",
    });
  }
  try {
    await db.run("BEGIN TRANSACTION");
    if (vendedor_id) {
      await db.run(`UPDATE Remitos SET vendedor_id=? WHERE id=?`, [
        vendedor_id,
        remitoId,
      ]);
    }
    const itemsViejos = await db.all(
      `SELECT producto_id, cantidad_entregada FROM Remitos_Items WHERE remito_id=?`,
      [remitoId],
    );
    for (const viejo of itemsViejos) {
      await db.run(
        `UPDATE Productos SET stock_disponible = stock_disponible + ? WHERE id=?`,
        [viejo.cantidad_entregada, viejo.producto_id],
      );
    }
    await db.run(`DELETE FROM Remitos_Items WHERE remito_id=?`, [remitoId]);
    for (const item of items) {
      await db.run(
        `INSERT INTO Remitos_Items (remito_id, producto_id, cantidad_entregada, precio) VALUES (?, ?, ?, ?)`,
        [remitoId, item.producto_id, item.cantidad, item.precio],
      );
      await db.run(
        `UPDATE Productos SET stock_disponible = stock_disponible - ? WHERE id=?`,
        [item.cantidad, item.producto_id],
      );
    }
    await db.run("COMMIT");
    res.json({ mensaje: "Remito editado y stock recalculado correctamente" });
  } catch (error) {
    await db.run("ROLLBACK");
    res.status(500).json({ error: "Error al editar el remito" });
  }
});

// RUTA ESPÍA PARA VER LA BASE DE DATOS DIRECTO
app.get("/api/debug", async (req, res) => {
  try {
    const datos = await db.all("SELECT * FROM Remitos_Items");
    res.json(datos);
  } catch (e) {
    res.json({ error: "error" });
  }
});

// ============================================================
// STATIC FILES Y FALLBACK ANGULAR
// ============================================================
app.use(
  express.static(path.join(__dirname, "..", "public", "frontend", "browser")),
);

app.get(/.*/, (req, res) => {
  res.sendFile(
    path.join(__dirname, "..", "public", "frontend", "browser", "index.html"),
  );
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`🚀 Servidor corriendo en http://127.0.0.1:${PORT}`);
});
